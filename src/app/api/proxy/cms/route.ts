import { NextRequest, NextResponse } from 'next/server';
import { createHmac, timingSafeEqual } from 'node:crypto';

import { resolveAdultFilter } from '@/lib/adult-filter';
import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig, getUserEnabledApiKeys } from '@/lib/config';
import { fetchPublicHttp, PublicHttpError } from '@/lib/public-http';
import { getEffectiveRequestOrigin } from '@/lib/request-protocol';
import { trustedCmsOrigin } from '@/lib/source-heartbeat-server';

export const runtime = 'nodejs';
export const fetchCache = 'force-no-store';

const ALLOWED_PATTERNS = [
  /\?ac=class/i,
  /\?ac=list/i,
  /\?ac=videolist/i,
  /\?ac=detail/i,
  /\/api\.php/i,
  /\/provide\/vod/i,
  /\/api\/vod/i,
  /\/index\.php/i,
];

const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/json, application/xml, text/xml, text/html, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Accept-Encoding': 'gzip, deflate',
  Connection: 'keep-alive',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
};

const noStore = { 'Cache-Control': 'private, no-store' };
const publicQueryKeys = new Set(['ac', 'wd', 'pg', 'ids', 't', 'h']);

interface MinimalSource {
  key?: string;
  name?: string;
  api?: string;
  is_adult?: unknown;
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept',
  };
}

function isAdultFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return (
      normalized === '1' ||
      normalized === 'true' ||
      normalized === 'yes' ||
      normalized === 'on'
    );
  }
  return false;
}

function findMatchedAdultSource(
  decodedUrl: string,
  allSources: MinimalSource[],
): MinimalSource | null {
  let targetOrigin = '';
  try {
    targetOrigin = new URL(decodedUrl).origin.toLowerCase();
  } catch {
    targetOrigin = '';
  }

  const lowerUrl = decodedUrl.toLowerCase();

  for (const source of allSources) {
    if (!isAdultFlag(source.is_adult)) continue;
    const sourceApi = (source.api || '').trim();
    if (!sourceApi) continue;

    try {
      const sourceOrigin = new URL(sourceApi).origin.toLowerCase();
      if (
        (targetOrigin && targetOrigin === sourceOrigin) ||
        lowerUrl.includes(sourceOrigin)
      ) {
        return source;
      }
    } catch {
      if (lowerUrl.includes(sourceApi.toLowerCase())) {
        return source;
      }
    }
  }

  return null;
}

function authenticatedCmsUser(request: NextRequest, local: boolean) {
  const login = getAuthInfoFromCookie(request);
  const password = process.env.PASSWORD;
  if (!password || !login) return false;
  if (local) return login.password === password;
  if (
    !login.username ||
    !login.signature ||
    !/^[\da-f]{64}$/i.test(login.signature)
  )
    return false;
  const expected = createHmac('sha256', password)
    .update(login.username)
    .digest();
  return timingSafeEqual(expected, Buffer.from(login.signature, 'hex'));
}

export async function GET(request: NextRequest) {
  const startTime = Date.now();
  const { searchParams } = new URL(request.url);
  const targetUrl = searchParams.get('url');

  if (!targetUrl) {
    return NextResponse.json(
      { error: 'Missing url parameter', code: 'MISSING_URL' },
      { status: 400, headers: noStore },
    );
  }

  let decodedUrl: string;
  try {
    decodedUrl = /^https?:\/\//i.test(targetUrl)
      ? targetUrl
      : decodeURIComponent(targetUrl);
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Failed to decode target url',
        code: 'DECODE_ERROR',
        details: String(error),
      },
      { status: 400, headers: noStore },
    );
  }

  const isAllowed = ALLOWED_PATTERNS.some((pattern) =>
    pattern.test(decodedUrl),
  );
  if (!isAllowed) {
    return NextResponse.json(
      {
        error: 'URL is blocked by allowlist',
        code: 'BLOCKED',
      },
      { status: 403, headers: noStore },
    );
  }

  let config: Awaited<ReturnType<typeof getConfig>> | null = null;
  let shouldFilterAdult = true;

  try {
    config = await getConfig();
    shouldFilterAdult = resolveAdultFilter(
      searchParams,
      config.SiteConfig.DisableYellowFilter,
    );
  } catch {
    const adultParam = searchParams.get('adult');
    const filterParam = searchParams.get('filter');
    shouldFilterAdult = !(
      adultParam === '1' ||
      adultParam === 'true' ||
      filterParam === 'off' ||
      filterParam === 'disable'
    );
  }

  if (shouldFilterAdult && config) {
    try {
      const allSources = (config.SourceConfig || []) as MinimalSource[];
      const matchedAdultSource = findMatchedAdultSource(decodedUrl, allSources);

      if (matchedAdultSource) {
        return NextResponse.json(
          {
            code: 1,
            msg: 'access denied',
            list: [],
            class: [],
            total: 0,
            page: 1,
            pagecount: 0,
          },
          {
            status: 200,
            headers: noStore,
          },
        );
      }
    } catch {
      // Config inspection failure leaves the public-only transport policy in place.
    }
  }

  try {
    const target = new URL(decodedUrl);
    const configured = config?.SourceConfig.filter((source) => {
      try {
        const base = new URL(source.api);
        return (
          base.origin === target.origin &&
          base.pathname === target.pathname &&
          [...base.searchParams].every(([key, value]) =>
            target.searchParams.getAll(key).includes(value),
          )
        );
      } catch {
        return false;
      }
    });
    const auth = verifyApiAuth(request);
    const enabledKeys = config && getUserEnabledApiKeys(config, auth.username);
    const origin = request.headers.get('origin');
    const sameOrigin =
      request.headers.get('sec-fetch-site') !== 'cross-site' &&
      (!origin ||
        origin === request.nextUrl.origin ||
        origin === getEffectiveRequestOrigin(request));
    const authorized = configured?.find(
      (source) =>
        !source.disabled &&
        !source.subscriptionSuspended &&
        (!enabledKeys || enabledKeys.has(source.key)) &&
        trustedCmsOrigin(source),
    );
    const trustedOrigin =
      authorized &&
      auth.isValid &&
      auth.role !== 'guest' &&
      sameOrigin &&
      authenticatedCmsUser(request, auth.isLocalMode)
        ? trustedCmsOrigin(authorized)
        : undefined;
    const cacheHeaders =
      config &&
      !configured?.length &&
      !request.headers.has('cookie') &&
      !request.headers.has('authorization') &&
      [...target.searchParams.keys()].every((key) => publicQueryKeys.has(key))
        ? {
            ...corsHeaders(),
            'Cache-Control': 'public, max-age=300, stale-while-revalidate=60',
          }
        : noStore;
    const response = await fetchPublicHttp(decodedUrl, {
      headers: {
        ...BROWSER_HEADERS,
        Referer: `${target.origin}/`,
        Origin: target.origin,
      },
      contextHeaders: true,
      signal: request.signal,
      timeoutMs: 20000,
      maxBytes: 4 * 1024 * 1024,
      trustedOrigin,
      trustedPath: trustedOrigin ? target.pathname : undefined,
      trustedQuery: trustedOrigin ? target.search : undefined,
    });
    if (!response.ok) {
      return NextResponse.json(
        {
          error: `Upstream server responded with ${response.status}`,
          code: 'UPSTREAM_ERROR',
          status: response.status,
        },
        { status: 502, headers: noStore },
      );
    }
    const text = await response.text();
    const headers = {
      ...cacheHeaders,
      'X-Proxy-Time': `${Date.now() - startTime}ms`,
    };
    try {
      return NextResponse.json(JSON.parse(text.trim().replace(/^\uFEFF/, '')), {
        headers,
      });
    } catch {
      return new NextResponse(text, {
        headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
  } catch (error) {
    const code = error instanceof PublicHttpError ? error.code : 'network';
    return NextResponse.json(
      { error: 'Proxy request failed', code: code.toUpperCase() },
      {
        status:
          code === 'timeout'
            ? 504
            : code === 'unsafe'
              ? 403
              : code === 'overloaded'
                ? 503
                : 502,
        headers: noStore,
      },
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...corsHeaders(),
      'Access-Control-Max-Age': '86400',
    },
  });
}
