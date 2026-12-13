import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  buildFilterProxyUrl,
  shouldUseServerSideEpisodeProxy,
} from '@/lib/episode-rewriter';
import { getEffectiveRequestOrigin } from '@/lib/request-protocol';
import {
  createBridgeResolveGuard,
  resolveBridgeEpisode,
} from '@/lib/tvbox/playback-cache';

export const runtime = 'nodejs';

const noStore = { 'Cache-Control': 'private, no-store' };

/**
 * Bridge episode reference. The web player resolves these through
 * /api/playback/resolve; this redirect serves clients that request the
 * episode address directly (native TV clients, manual opening).
 */
export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const username =
    getAuthInfoFromCookie(request)?.username ||
    (authResult.isLocalMode ? '__local__' : '');
  const rawRef = `${request.nextUrl.pathname}${request.nextUrl.search}`;
  const origin = getEffectiveRequestOrigin(request);
  const bridgeGuard = createBridgeResolveGuard(rawRef, {
    username,
    origin,
  });
  try {
    const resolution = await resolveBridgeEpisode(rawRef, {
      username,
      origin,
      signal: request.signal,
      guard: bridgeGuard,
    });
    if (!resolution || resolution.error || !resolution.resolvedUrl) {
      return NextResponse.json(
        {
          error: resolution?.error || '无效的 Bridge 集数引用',
          ...(resolution?.bridgeCode
            ? { bridgeCode: resolution.bridgeCode }
            : {}),
        },
        {
          status:
            !resolution || resolution.bridgeCode === 'invalid-reference'
              ? 400
              : 502,
          headers: noStore,
        },
      );
    }
    let target = resolution.resolvedUrl;
    if (resolution.mediaType === 'hls') {
      const config = await getConfig().catch(() => null);
      if (
        resolution.referer ||
        shouldUseServerSideEpisodeProxy(config, request)
      )
        target = buildFilterProxyUrl(request, target, resolution.referer);
    }
    if (bridgeGuard) {
      const finalFailure = await bridgeGuard.verify();
      if (finalFailure) {
        return NextResponse.json(
          {
            error: finalFailure.error || 'Bridge 站点未批准',
            bridgeCode: finalFailure.bridgeCode,
          },
          { status: 502, headers: noStore },
        );
      }
    }
    return new NextResponse(null, {
      status: 302,
      headers: { ...noStore, Location: target },
    });
  } finally {
    bridgeGuard?.release();
  }
}
