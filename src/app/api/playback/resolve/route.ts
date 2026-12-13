import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  buildFilterProxyUrl,
  isSourceAdFilterDisabled,
  shouldUseServerSideEpisodeProxy,
} from '@/lib/episode-rewriter';
import { resolveExternalPlaybackUrl } from '@/lib/playback-url-resolver';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { getEffectiveRequestOrigin } from '@/lib/request-protocol';
import { findApiSite } from '@/lib/search-expansion';
import { resolveBridgeEpisode } from '@/lib/tvbox/playback-cache';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authInfo?.username || (authResult.isLocalMode ? '__local__' : '');
  const { searchParams } = new URL(request.url);
  const rawUrl = (searchParams.get('url') || '').trim();
  const source = (searchParams.get('source') || '').trim();

  if (!rawUrl) {
    return NextResponse.json({ error: 'Missing url' }, { status: 400 });
  }

  if (source && source !== 'private_library') {
    if (!(await findApiSite(source, username))) {
      return NextResponse.json(
        { error: 'Source is not available for current user' },
        { status: 403 },
      );
    }
  }

  const bridge = await resolveBridgeEpisode(rawUrl, {
    username,
    origin: getEffectiveRequestOrigin(request),
    signal: request.signal,
    refresh: searchParams.get('mediaRefresh') === '1',
    failedVersion: searchParams.get('failedVersion') || undefined,
    auto: searchParams.get('auto') === '1',
    source,
  });
  if (bridge?.error) {
    // Never hand the opaque episode reference back as a playable address.
    return NextResponse.json(
      { ...bridge, playbackUrl: '', proxied: false },
      { status: 502, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
  const resolution =
    bridge ??
    (await resolveExternalPlaybackUrl(rawUrl, {
      signal: request.signal,
    }));
  let playbackUrl = resolution.resolvedUrl || rawUrl;
  let proxied = false;

  try {
    const config = await getConfig();
    if (
      source !== 'private_library' &&
      isLikelyHlsUrl(playbackUrl) &&
      // Bridge media that needs a Referer can only play through the signed proxy.
      ((bridge && resolution.referer) ||
        (shouldUseServerSideEpisodeProxy(config, request) &&
          !isSourceAdFilterDisabled(config, source)))
    ) {
      playbackUrl = buildFilterProxyUrl(
        request,
        playbackUrl,
        resolution.referer,
      );
      proxied = playbackUrl !== resolution.resolvedUrl;
    }
  } catch {
    // Keep the resolved direct URL when config lookup fails.
  }

  return NextResponse.json(
    {
      ...resolution,
      playbackUrl,
      proxied,
    },
    {
      headers: {
        // Bridge addresses may be short-lived or signed; the server cache owns their TTL.
        'Cache-Control': bridge ? 'private, no-store' : 'private, max-age=60',
      },
    },
  );
}
