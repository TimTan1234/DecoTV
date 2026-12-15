/* eslint-disable @typescript-eslint/no-explicit-any */

import { NextResponse } from 'next/server';

import {
  buildAdFilterConfigFromEnv,
  filterM3U8WithBypass,
} from '@/lib/ad-filter';
import { getConfig } from '@/lib/config';
import { playbackToken, registerVod } from '@/lib/hls-prefetch';
import {
  getBaseUrl,
  resolveUrl,
  signM3U8ProxyRequest,
  verifyM3U8ProxySignature,
} from '@/lib/m3u8-proxy';
import {
  fetchWithValidatedRedirects,
  normalizeHeaderUrl,
} from '@/lib/proxy-security';
import { isLocalHttpFailure, PublicHttpError } from '@/lib/public-http-queue';
import { getEffectiveRequestOrigin } from '@/lib/request-protocol';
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
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const FETCH_TIMEOUT_MS = 10000;
const FETCH_RETRY_TIMEOUT_MS = 6000;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_UPSTREAM_ATTEMPTS = 6;

/**
 * 解析广告过滤是否启用：admin 后台开关 > 环境变量 > 默认开。
 * 后台未配置时回落到 ENABLE_AD_FILTER；都没配置时默认 true。
 */
async function isAdFilterEnabled(): Promise<boolean> {
  try {
    const cfg = await getConfig();
    if (typeof cfg?.AdFilterConfig?.enabled === 'boolean') {
      return cfg.AdFilterConfig.enabled;
    }
  } catch {
    // ignore - fallback to env
  }
  const flag = process.env.ENABLE_AD_FILTER;
  if (flag === undefined) return true;
  return flag === 'true' || flag === '1';
}

function buildProxyUrl(
  request: Request,
  upstreamUrl: string,
  referer?: string,
): string {
  const signature = signM3U8ProxyRequest(upstreamUrl, referer);
  const proxyUrl = new URL(
    '/api/proxy/m3u8-filter',
    getEffectiveRequestOrigin(request),
  );
  const player = playbackToken(request);
  if (player) proxyUrl.searchParams.set('pf', player);
  proxyUrl.searchParams.set('url', upstreamUrl);
  if (referer) proxyUrl.searchParams.set('referer', referer);
  if (signature) proxyUrl.searchParams.set('sig', signature);
  return proxyUrl.toString();
}

function shouldProxyMediaAssets(): boolean {
  const flag = process.env.M3U8_DIRECT_MEDIA;
  return !(flag === 'true' || flag === '1');
}

function inferAssetKind(upstreamUrl: string): 'segment' | 'key' | 'map' {
  const pathname = (() => {
    try {
      return new URL(upstreamUrl).pathname.toLowerCase();
    } catch {
      return upstreamUrl.toLowerCase();
    }
  })();

  if (pathname.endsWith('.key')) return 'key';
  if (
    pathname.endsWith('.mp4') ||
    pathname.endsWith('.m4s') ||
    pathname.endsWith('.m4v')
  ) {
    return 'map';
  }
  return 'segment';
}

function shouldRetryUpstreamStatus(status: number): boolean {
  return (
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

function pushUnique<T>(items: T[], item: T) {
  if (!items.includes(item)) {
    items.push(item);
  }
}

function buildAssetProxyUrl(
  request: Request,
  upstreamUrl: string,
  referer?: string,
  kind: 'segment' | 'key' | 'map' = inferAssetKind(upstreamUrl),
): string {
  const signature = signM3U8ProxyRequest(upstreamUrl, referer);
  if (!signature) return upstreamUrl;

  const proxyUrl = new URL(
    '/api/proxy/m3u8-asset',
    getEffectiveRequestOrigin(request),
  );
  proxyUrl.searchParams.set('url', upstreamUrl);
  proxyUrl.searchParams.set('kind', kind);
  if (referer) proxyUrl.searchParams.set('referer', referer);
  proxyUrl.searchParams.set('sig', signature);
  return proxyUrl.toString();
}

function rewriteUriAttribute(
  line: string,
  baseUrl: string,
  request: Request,
  referer: string | undefined,
  target: 'playlist' | 'asset',
  kind?: 'segment' | 'key' | 'map',
): string {
  return line.replace(/URI="([^"]+)"/, (match, uri) => {
    const resolvedUrl = resolveUrl(baseUrl, uri);
    const rewrittenUrl =
      target === 'playlist'
        ? buildProxyUrl(request, resolvedUrl, referer)
        : shouldProxyMediaAssets()
          ? buildAssetProxyUrl(request, resolvedUrl, referer, kind)
          : resolvedUrl;
    return match.replace(uri, rewrittenUrl);
  });
}

/**
 * 主播放列表（含 #EXT-X-STREAM-INF）：把每个变体 URL 改写为再次走本路由，
 * 这样客户端最终拿到的变体也会被过滤。
 */
function rewriteMasterPlaylist(
  content: string,
  baseUrl: string,
  request: Request,
  referer?: string,
): string {
  const lines = content.split('\n');
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    if (
      line.trim().startsWith('#EXT-X-MEDIA:') ||
      line.trim().startsWith('#EXT-X-I-FRAME-STREAM-INF:')
    ) {
      line = rewriteUriAttribute(line, baseUrl, request, referer, 'playlist');
    }

    out.push(line);

    if (line.trim().startsWith('#EXT-X-STREAM-INF:')) {
      // 下一行是变体 URL
      if (i + 1 < lines.length) {
        const variantLine = lines[i + 1].trim();
        if (variantLine && !variantLine.startsWith('#')) {
          const absolute = resolveUrl(baseUrl, variantLine);
          out.push(buildProxyUrl(request, absolute, referer));
          i++;
          continue;
        }
      }
    }
  }

  return out.join('\n');
}

/**
 * 变体播放列表：默认把分片、初始化片段和 key 都改写为同源代理。
 * Firefox 对跨域 HLS 分片更严格；直连上游 CDN 会导致播放失败或偶发卡顿。
 * 高级用户如需节省服务端带宽，可设置 M3U8_DIRECT_MEDIA=true 回退直连。
 */
function rewriteVariantPlaylist(
  content: string,
  baseUrl: string,
  request: Request,
  referer?: string,
): string {
  const lines = content.split('\n');
  const proxyMedia = shouldProxyMediaAssets();

  return lines
    .map((rawLine) => {
      const line = rawLine.trimEnd();

      if (line.startsWith('#EXT-X-MAP:')) {
        return rewriteUriAttribute(
          line,
          baseUrl,
          request,
          referer,
          'asset',
          'map',
        );
      }

      if (line.startsWith('#EXT-X-KEY:')) {
        return rewriteUriAttribute(
          line,
          baseUrl,
          request,
          referer,
          'asset',
          'key',
        );
      }

      if (
        line.startsWith('#EXT-X-PART:') ||
        line.startsWith('#EXT-X-PRELOAD-HINT:')
      ) {
        return rewriteUriAttribute(
          line,
          baseUrl,
          request,
          referer,
          'asset',
          'segment',
        );
      }

      if (line && !line.startsWith('#')) {
        const resolvedUrl = resolveUrl(baseUrl, line);
        return proxyMedia
          ? buildAssetProxyUrl(request, resolvedUrl, referer, 'segment')
          : resolvedUrl;
      }

      return line;
    })
    .join('\n');
}

async function readTextWithLimit(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error('Playlist too large');
  }

  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw new Error('Playlist too large');
    }
    text += decoder.decode(value, { stream: true });
  }

  text += decoder.decode();
  return text;
}

function proxyErrorResponse(
  error: string,
  status: number,
  errorKind: MediaErrorKind,
  extra?: { upstreamStatus?: number; localOverload?: boolean },
) {
  const headers = new Headers();
  headers.set('Cache-Control', 'no-store');
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Range, Accept');
  headers.set(
    'Access-Control-Expose-Headers',
    `${MEDIA_ERROR_HEADER}, ${UPSTREAM_STATUS_HEADER}`,
  );
  headers.set(MEDIA_ERROR_HEADER, errorKind);
  if (extra?.upstreamStatus !== undefined) {
    headers.set(UPSTREAM_STATUS_HEADER, String(extra.upstreamStatus));
  }
  if (extra?.localOverload) {
    headers.set('X-DecoTV-Local-Overload', '1');
  }
  return NextResponse.json(
    {
      error,
      errorKind,
      ...(extra?.upstreamStatus !== undefined
        ? { status: extra.upstreamStatus }
        : {}),
    },
    { status, headers },
  );
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get('url');

  if (!url) {
    return NextResponse.json({ error: 'Missing url' }, { status: 400 });
  }

  const decodedUrl = url.trim();
  if (!decodedUrl) {
    return NextResponse.json({ error: 'Invalid url' }, { status: 400 });
  }

  const explicitReferer = searchParams.get('referer') || undefined;
  if (
    !verifyM3U8ProxySignature(
      decodedUrl,
      explicitReferer,
      searchParams.get('sig'),
    )
  ) {
    return proxyErrorResponse(
      'Invalid signature',
      403,
      'proxy-invalid-signature',
    );
  }

  const ua = request.headers.get('user-agent') || DEFAULT_UA;

  // 上游资源站常按 Referer/Origin 做白名单校验。优先级：
  //   1. URL 显式参数 ?referer=...（客户端已知最准确的来源）
  //   2. 上游 URL 自身的 origin（很多源站允许同源 Referer）
  //   3. 入站请求自带的 Referer（最后兜底）
  const sanitizedExplicitReferer = normalizeHeaderUrl(explicitReferer);
  const inboundReferer = normalizeHeaderUrl(request.headers.get('referer'));
  let fallbackReferer: string | undefined;
  let playlistDirectoryReferer: string | undefined;
  try {
    fallbackReferer = new URL(decodedUrl).origin + '/';
    playlistDirectoryReferer = new URL('.', decodedUrl).toString();
  } catch {
    fallbackReferer = undefined;
    playlistDirectoryReferer = undefined;
  }
  const refererToSend =
    sanitizedExplicitReferer || fallbackReferer || inboundReferer;

  const buildUpstreamHeaders = (
    refererValue?: string,
    userAgent = ua,
    includeOrigin = true,
  ) => {
    const headers: Record<string, string> = {
      Accept:
        'application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*;q=0.6',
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
    return headers;
  };

  let effectiveRefererToSend = refererToSend;

  const attempts: Array<{
    referer?: string;
    userAgent: string;
    includeOrigin: boolean;
  }> = [];
  const pushAttempt = (
    referer: string | undefined,
    userAgent: string,
    includeOrigin: boolean,
  ) => {
    if (
      attempts.some(
        (attempt) =>
          attempt.referer === referer &&
          attempt.userAgent === userAgent &&
          attempt.includeOrigin === includeOrigin,
      )
    ) {
      return;
    }
    attempts.push({ referer, userAgent, includeOrigin });
  };

  const refererCandidates: Array<string | undefined> = [];
  pushUnique(refererCandidates, refererToSend);
  pushUnique(refererCandidates, fallbackReferer);
  pushUnique(refererCandidates, playlistDirectoryReferer);
  pushUnique(refererCandidates, inboundReferer);
  pushUnique(refererCandidates, undefined);

  pushAttempt(refererToSend, ua, true);
  for (const referer of refererCandidates) {
    pushAttempt(referer, ua, true);
  }
  for (const referer of refererCandidates) {
    pushAttempt(referer, DESKTOP_UA, true);
  }
  for (const referer of refererCandidates) {
    pushAttempt(referer, DESKTOP_UA, false);
  }

  let upstream: Response | null = null;
  let lastErrorTimeout = false;
  for (const [index, attempt] of attempts
    .slice(0, MAX_UPSTREAM_ATTEMPTS)
    .entries()) {
    try {
      const response = await fetchWithValidatedRedirects(
        decodedUrl,
        {
          cache: 'no-store',
          signal: request.signal,
          headers: buildUpstreamHeaders(
            attempt.referer,
            attempt.userAgent,
            attempt.includeOrigin,
          ),
        },
        {
          lane: 'media',
          timeoutMs: index === 0 ? FETCH_TIMEOUT_MS : FETCH_RETRY_TIMEOUT_MS,
          maxRedirects: MAX_REDIRECTS,
        },
      );

      upstream = response;
      effectiveRefererToSend = attempt.referer;
      if (response.ok || !shouldRetryUpstreamStatus(response.status)) {
        break;
      }

      await response.body?.cancel().catch(() => undefined);
    } catch (e: any) {
      if (e instanceof PublicHttpError && e.code === 'unsafe')
        return NextResponse.json({ error: 'Invalid URL' }, { status: 400 });
      if (isLocalHttpFailure(e))
        return proxyErrorResponse(
          'Local media request unavailable',
          503,
          'proxy-local-overload',
          { localOverload: true },
        );
      lastErrorTimeout =
        e?.name === 'TimeoutError' ||
        e?.name === 'AbortError' ||
        /timeout|timed out|abort/i.test(String(e?.message || ''));
      continue;
    }
  }

  if (!upstream) {
    return proxyErrorResponse(
      lastErrorTimeout ? 'Upstream fetch timed out' : 'Upstream fetch failed',
      lastErrorTimeout ? 504 : 502,
      lastErrorTimeout ? 'upstream-timeout' : 'upstream-network',
    );
  }

  if (!upstream.ok) {
    const classified = classifyUpstreamHttpStatus(upstream.status);
    return proxyErrorResponse(
      classified.message,
      classified.proxyStatus,
      classified.kind,
      { upstreamStatus: upstream.status },
    );
  }

  let content: string;
  try {
    content = await readTextWithLimit(upstream, MAX_PLAYLIST_BYTES);
  } catch (e: any) {
    return proxyErrorResponse(
      e?.message || 'Unable to read playlist',
      502,
      'proxy-internal-error',
    );
  }

  if (!content.trimStart().startsWith('#EXTM3U')) {
    return proxyErrorResponse(
      'Upstream is not an m3u8 playlist',
      502,
      'proxy-internal-error',
    );
  }
  // 跟随重定向后实际拿到内容的 URL，作为相对路径解析的 baseUrl
  const finalUrl = upstream.url || decodedUrl;
  const baseUrl = getBaseUrl(finalUrl);

  let body: string;
  let adsRemoved = 0;
  let adsDuration = 0;
  let adFilterBypassed = false;

  if (content.includes('#EXT-X-STREAM-INF')) {
    // 把当前请求用的 referer 透传到变体 URL 的代理参数里，
    // 否则下一跳又会因为没有 Referer 被上游拒
    body = rewriteMasterPlaylist(
      content,
      baseUrl,
      request,
      effectiveRefererToSend,
    );
  } else {
    const rewritten = rewriteVariantPlaylist(
      content,
      baseUrl,
      request,
      effectiveRefererToSend,
    );
    // 调试/对照场景：?adfilter=false 让代理只做 referer 透传 + 相对路径绝对化，
    // 不删任何广告段，方便客户端拿到原始时间轴
    const queryDisable =
      searchParams.get('adfilter') === 'false' ||
      searchParams.get('adfilter') === '0';
    if ((await isAdFilterEnabled()) && !queryDisable) {
      const result = filterM3U8WithBypass(
        rewritten,
        buildAdFilterConfigFromEnv(),
      );
      body = result.body;
      adsRemoved = result.adsRemoved;
      adsDuration = result.adsDuration;
      adFilterBypassed = result.bypassed;
    } else {
      body = rewritten;
    }
    if (shouldProxyMediaAssets()) body = registerVod(request, body);
  }

  const headers = new Headers();
  headers.set(
    'Content-Type',
    upstream.headers.get('Content-Type') || 'application/vnd.apple.mpegurl',
  );
  headers.set(
    'Cache-Control',
    playbackToken(request) ? 'private, no-store' : 'no-cache',
  );
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Range, Accept');
  headers.set(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, X-Ads-Removed, X-Ads-Duration, X-Ad-Filter-Bypassed',
  );
  if (adsRemoved > 0) {
    headers.set('X-Ads-Removed', String(adsRemoved));
    headers.set('X-Ads-Duration', adsDuration.toFixed(1));
  }
  if (adFilterBypassed) {
    headers.set('X-Ad-Filter-Bypassed', 'unsafe-filter-result');
  }

  return new Response(body, { status: 200, headers });
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Range, Accept',
    },
  });
}
