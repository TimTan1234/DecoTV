/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextResponse } from 'next/server';

import { closePlayback, prefetchSegment } from '@/lib/hls-prefetch';
import { normalizeHlsSegment } from '@/lib/hls-segment';
import {
  mediaBudget,
  mediaContexts,
  shouldRetryUpstreamStatus,
} from '@/lib/hls-upstream';
import { verifyM3U8ProxySignature } from '@/lib/m3u8-proxy';
import { retryAfterSeconds } from '@/lib/media-backoff';
import { fetchWithValidatedRedirects } from '@/lib/proxy-security';
import { isLocalHttpFailure, PublicHttpError } from '@/lib/public-http-queue';
import {
  classifyUpstreamHttpStatus,
  MEDIA_ERROR_HEADER,
  type MediaErrorKind,
  UPSTREAM_STATUS_HEADER,
} from '@/lib/tvbox/bridge-policy';

export const runtime = 'nodejs';

const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 10; AndroidTV) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;

function withCorsHeaders(headers: Headers) {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Range, Origin, Accept',
  );
  headers.set(
    'Access-Control-Expose-Headers',
    `Content-Length, Content-Range, Accept-Ranges, Content-Type, X-DecoTV-Prefetch, X-DecoTV-Prefetch-Stats, Retry-After, ${MEDIA_ERROR_HEADER}, ${UPSTREAM_STATUS_HEADER}`,
  );
}

function jsonError(
  error: string,
  status: number,
  options?: {
    errorKind?: MediaErrorKind;
    upstreamStatus?: number;
    retryAfter?: string | null;
    localOverload?: boolean;
  },
) {
  const headers = new Headers();
  withCorsHeaders(headers);
  headers.set('Cache-Control', 'no-store');
  if (status === 429)
    headers.set(
      'Retry-After',
      String(retryAfterSeconds(options?.retryAfter ?? null)),
    );
  if (options?.errorKind) headers.set(MEDIA_ERROR_HEADER, options.errorKind);
  if (options?.upstreamStatus !== undefined)
    headers.set(UPSTREAM_STATUS_HEADER, String(options.upstreamStatus));
  if (options?.localOverload) headers.set('X-DecoTV-Local-Overload', '1');
  return NextResponse.json(
    {
      error,
      ...(options?.errorKind ? { errorKind: options.errorKind } : {}),
      ...(options?.upstreamStatus !== undefined
        ? { status: options.upstreamStatus }
        : {}),
    },
    { status, headers },
  );
}

function inferContentType(decodedUrl: string, kind: string | null) {
  const pathname = (() => {
    try {
      return new URL(decodedUrl).pathname.toLowerCase();
    } catch {
      return decodedUrl.toLowerCase();
    }
  })();

  if (kind === 'key' || pathname.endsWith('.key')) {
    return 'application/octet-stream';
  }
  if (pathname.endsWith('.m4s') || pathname.endsWith('.m4v')) {
    return 'video/iso.segment';
  }
  if (pathname.endsWith('.mp4')) {
    return 'video/mp4';
  }
  if (pathname.endsWith('.aac')) {
    return 'audio/aac';
  }
  if (pathname.endsWith('.vtt')) {
    return 'text/vtt; charset=utf-8';
  }
  return 'video/mp2t';
}

function copyHeader(
  from: Headers,
  to: Headers,
  sourceKey: string,
  targetKey = sourceKey,
) {
  const value = from.get(sourceKey);
  if (value) {
    to.set(targetKey, value);
  }
}

async function handleAssetRequest(request: Request, method: 'GET' | 'HEAD') {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get('url');
  const referer = searchParams.get('referer') || undefined;
  const kind = searchParams.get('kind');

  if (!url) {
    return jsonError('Missing url', 400);
  }

  const decodedUrl = url.trim();
  if (!decodedUrl) {
    return jsonError('Invalid url', 400);
  }

  if (!verifyM3U8ProxySignature(decodedUrl, referer, searchParams.get('sig'))) {
    return jsonError('Invalid signature', 403, {
      errorKind: 'proxy-invalid-signature',
    });
  }

  const segment = method === 'GET' && kind === 'segment';
  const range = request.headers.get('range');
  // bytes=0- requests the entire object. Read it once, from the PNG signature.
  let fetchWhole = segment && /^bytes=0-$/i.test(range ?? '');
  const buildRequestHeaders = (
    refererValue?: string,
    userAgent = request.headers.get('user-agent') || DEFAULT_UA,
    includeOrigin = true,
  ) => {
    const headers: Record<string, string> = {
      Accept: '*/*',
      'User-Agent': userAgent,
    };

    if (refererValue) {
      headers.Referer = refererValue;
      if (includeOrigin) {
        try {
          headers.Origin = new URL(refererValue).origin;
        } catch {
          // ignore
        }
      }
    }

    if (range && !fetchWhole) {
      headers.Range = range;
    }
    return headers;
  };

  const requestUa = request.headers.get('user-agent') || DEFAULT_UA;
  const attempts = mediaContexts(decodedUrl, referer, requestUa);
  const remaining = mediaBudget(FETCH_TIMEOUT_MS);
  const prefetch =
    segment && (!range || fetchWhole)
      ? prefetchSegment(request, decodedUrl, referer, requestUa)
      : undefined;
  const reuse = await prefetch?.read();
  let upstream: Response | null = reuse ?? null;
  let lastErrorTimeout = false;
  for (const attempt of reuse ? [] : attempts) {
    try {
      const fetchAsset = () =>
        fetchWithValidatedRedirects(
          decodedUrl,
          {
            cache: 'no-store',
            signal: request.signal,
            headers: buildRequestHeaders(
              attempt.referer,
              attempt.userAgent,
              attempt.includeOrigin,
            ),
            method,
          },
          {
            lane: 'media',
            timeoutMs: remaining(),
            maxRedirects: MAX_REDIRECTS,
            maxBytes: 64 * 1024 * 1024,
          },
        );
      let response = await fetchAsset();
      prefetch?.onStatus(response.status);
      // A partial PNG cannot be normalized in isolation. Ignore the client
      // range and return a full 200 instead of mixing raw and stripped offsets.
      if (
        segment &&
        range &&
        !fetchWhole &&
        response.status === 206 &&
        /^image\/png(?:;|$)/i.test(response.headers.get('content-type') ?? '')
      ) {
        await response.body?.cancel().catch(() => undefined);
        fetchWhole = true;
        response = await fetchAsset();
      }
      upstream = response;
      if (
        response.ok ||
        response.status === 206 ||
        !shouldRetryUpstreamStatus(response.status)
      ) {
        break;
      }
      await response.body?.cancel().catch(() => undefined);
    } catch (e: any) {
      if (e instanceof PublicHttpError && e.code === 'unsafe')
        return jsonError('Invalid URL', 400);
      if (isLocalHttpFailure(e))
        return jsonError('Local media request unavailable', 503, {
          errorKind: 'proxy-local-overload',
          localOverload: true,
        });
      lastErrorTimeout =
        e?.name === 'TimeoutError' ||
        e?.name === 'AbortError' ||
        /timeout|timed out|abort/i.test(String(e?.message || ''));
      upstream = null;
      break;
    }
  }

  if (!upstream) {
    return jsonError(
      lastErrorTimeout ? 'Upstream fetch timed out' : 'Upstream fetch failed',
      lastErrorTimeout ? 504 : 502,
      { errorKind: lastErrorTimeout ? 'upstream-timeout' : 'upstream-network' },
    );
  }

  if (!upstream.ok && upstream.status !== 206) {
    await upstream.body?.cancel().catch(() => undefined);
    const classified = classifyUpstreamHttpStatus(upstream.status);
    return jsonError(classified.message, classified.proxyStatus, {
      errorKind: classified.kind,
      upstreamStatus: upstream.status,
      retryAfter: upstream.headers.get('retry-after'),
    });
  }

  const headers = new Headers();
  withCorsHeaders(headers);
  headers.set(
    'Cache-Control',
    kind === 'key' ? 'public, max-age=3600' : 'no-cache',
  );
  headers.set('Vary', 'Range');
  if (prefetch) {
    headers.set('Cache-Control', 'private, no-store');
    headers.set('X-DecoTV-Prefetch', reuse ? prefetch.status : 'miss');
    headers.set('X-DecoTV-Prefetch-Stats', prefetch.stats());
  }
  copyHeader(upstream.headers, headers, 'content-type', 'Content-Type');
  copyHeader(upstream.headers, headers, 'content-length', 'Content-Length');
  copyHeader(upstream.headers, headers, 'content-range', 'Content-Range');
  copyHeader(upstream.headers, headers, 'accept-ranges', 'Accept-Ranges');
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', inferContentType(decodedUrl, kind));
  }
  if (!headers.has('Accept-Ranges')) {
    headers.set('Accept-Ranges', 'bytes');
  }

  let body: ReadableStream<Uint8Array> | null =
    method === 'HEAD' ? null : upstream.body;
  // A CDN may return 206 even without Range. Only promote a proven full
  // representation. Preserve real partial responses for byte-range playlists.
  let status = upstream.status;
  if (segment && fetchWhole && status === 206) {
    const span = /^bytes 0-(\d+)\/(\d+)$/i.exec(
      headers.get('Content-Range') ?? '',
    );
    if (!span || Number(span[1]) + 1 !== Number(span[2])) {
      await body?.cancel().catch(() => undefined);
      return jsonError('Incomplete upstream segment', 502);
    }
    status = 200;
    headers.delete('Content-Range');
  }
  if (body && segment && status === 200 && !headers.has('Content-Range')) {
    if (upstream.headers.has('content-encoding'))
      headers.delete('Content-Length');
    body = await normalizeHlsSegment(body, headers);
  }
  return new Response(body, {
    status,
    headers,
  });
}

export async function OPTIONS() {
  const headers = new Headers();
  withCorsHeaders(headers);
  return new Response(null, { status: 204, headers });
}

export async function DELETE(request: Request) {
  closePlayback(request);
  return new Response(null, { status: 204 });
}

export async function HEAD(request: Request) {
  return handleAssetRequest(request, 'HEAD');
}

export async function GET(request: Request) {
  return handleAssetRequest(request, 'GET');
}
