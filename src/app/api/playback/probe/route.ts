import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  buildFilterProxyUrl,
  isSourceAdFilterDisabled,
  shouldUseServerSideEpisodeProxy,
} from '@/lib/episode-rewriter';
import {
  isInternalPlaybackPath,
  probePlaybackUrl,
  selectEffectivePlaybackTarget,
} from '@/lib/playback-probe';
import { playbackRuntime, PROBE_QUEUE_WAIT_MS } from '@/lib/playback-runtime';
import { resolveExternalPlaybackUrl } from '@/lib/playback-url-resolver';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { getEffectiveRequestOrigin } from '@/lib/request-protocol';
import { findApiSite } from '@/lib/search-expansion';
import { shouldRefreshBridgeMedia } from '@/lib/tvbox/bridge-policy';
import {
  type BridgeResolution,
  createBridgeResolveGuard,
  resolveBridgeEpisode,
} from '@/lib/tvbox/playback-cache';
import { normalizeResolutionLevel } from '@/lib/video-quality';

export const runtime = 'nodejs';

const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const MIN_PROBE_TIMEOUT_MS = 2500;
const MAX_PROBE_TIMEOUT_MS = 15000;

function clampProbeTimeout(rawValue: string | null): number {
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_PROBE_TIMEOUT_MS;
  }
  return Math.max(
    MIN_PROBE_TIMEOUT_MS,
    Math.min(MAX_PROBE_TIMEOUT_MS, Math.round(value)),
  );
}

function buildProbeFailure(input: {
  message: string;
  failureKind:
    | 'empty'
    | 'timeout'
    | 'resolver'
    | 'manifest'
    | 'fragment'
    | 'media'
    | 'network'
    | 'unsupported'
    | 'unknown';
  mediaType?: 'hls' | 'file' | 'page' | 'unknown';
  resolvedUrl?: string;
}) {
  return {
    quality: '未知',
    loadSpeed: '未知',
    pingTime: 0,
    hasError: true,
    status: 'failed',
    message: input.message,
    failureKind: input.failureKind,
    testedAt: Date.now(),
    resolvedUrl: input.resolvedUrl,
    mediaType: input.mediaType || 'unknown',
  };
}

function buildProbePartial(input: {
  message: string;
  failureKind:
    | 'empty'
    | 'timeout'
    | 'resolver'
    | 'manifest'
    | 'fragment'
    | 'media'
    | 'network'
    | 'unsupported'
    | 'unknown';
  mediaType?: 'hls' | 'file' | 'page' | 'unknown';
  resolvedUrl?: string;
}) {
  return {
    quality: '未知',
    loadSpeed: '未知',
    pingTime: 0,
    hasError: false,
    status: 'partial',
    message: input.message,
    playable: false,
    failureKind: input.failureKind,
    testedAt: Date.now(),
    resolvedUrl: input.resolvedUrl,
    mediaType: input.mediaType || 'unknown',
  };
}

function resolveInternalPlaybackUrl(
  request: NextRequest,
  rawUrl: string,
): string | null {
  try {
    const origin = getEffectiveRequestOrigin(request);
    const parsed = new URL(rawUrl, origin);
    if (parsed.origin === origin && isInternalPlaybackPath(parsed.pathname))
      return parsed.toString();
  } catch {
    return null;
  }

  return null;
}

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
  const timeoutMs = clampProbeTimeout(searchParams.get('timeoutMs'));
  const deadline = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(timeoutMs + PROBE_QUEUE_WAIT_MS),
  ]);

  if (!rawUrl) {
    return NextResponse.json(
      buildProbeFailure({
        message: '播放地址为空',
        failureKind: 'empty',
      }),
      { status: 400 },
    );
  }

  const origin = getEffectiveRequestOrigin(request);
  const auto = searchParams.get('auto') === '1';
  const bridgeGuard = createBridgeResolveGuard(rawUrl, {
    username,
    origin,
    auto,
    source,
  });
  const probeBridgeFailure = (failure: {
    error?: string;
    bridgeCode?: string;
    bridgeReason?: string;
    attemptedLines?: number;
    failureKind?: 'timeout' | 'resolver';
  }) =>
    NextResponse.json(
      {
        ...buildProbeFailure({
          message: failure.error || 'Bridge 媒体地址刷新失败',
          failureKind:
            failure.failureKind ??
            (failure.bridgeCode === 'timeout' ? 'timeout' : 'resolver'),
        }),
        ...(failure.bridgeCode ? { bridgeCode: failure.bridgeCode } : {}),
        ...(failure.bridgeReason && { bridgeReason: failure.bridgeReason }),
        ...(failure.attemptedLines && {
          attemptedLines: failure.attemptedLines,
        }),
        resolved: false,
        playbackUrl: '',
        resolvedUrl: '',
        proxied: false,
        referer: undefined,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  const probeDenied = (failure: BridgeResolution) =>
    probeBridgeFailure({
      error: failure.error || 'Bridge 站点未批准',
      bridgeCode: failure.bridgeCode,
      bridgeReason: failure.bridgeReason,
      attemptedLines: failure.attemptedLines,
    });

  try {
    if (source && source !== 'private_library') {
      if (!(await findApiSite(source, username))) {
        return NextResponse.json(
          { error: 'Source is not available for current user' },
          { status: 403 },
        );
      }
      const preResolveFailure = bridgeGuard?.check();
      if (preResolveFailure) return probeDenied(preResolveFailure);
    }

    const alreadyRefreshed = searchParams.get('mediaRefresh') === '1';
    let bridge = await resolveBridgeEpisode(rawUrl, {
      username,
      origin,
      signal: deadline,
      // Only an explicit media refresh re-resolves; a manual speed test reuses
      // the server's short-lived address.
      refresh: alreadyRefreshed,
      failedVersion: searchParams.get('failedVersion') || undefined,
      auto,
      source,
      guard: bridgeGuard,
    });
    if (bridge?.error) {
      return probeDenied(bridge);
    }
    const internalPlaybackUrl = bridge
      ? null
      : resolveInternalPlaybackUrl(request, rawUrl);
    let resolution = bridge
      ? bridge
      : internalPlaybackUrl
        ? {
            originalUrl: rawUrl,
            resolvedUrl: internalPlaybackUrl,
            mediaType: isLikelyHlsUrl(internalPlaybackUrl)
              ? ('hls' as const)
              : ('file' as const),
            resolved: false,
            referer: undefined,
            contentType: undefined,
          }
        : await resolveExternalPlaybackUrl(rawUrl, { signal: deadline });
    let playbackUrl = resolution.resolvedUrl || rawUrl;
    let proxied = false;

    if (!playbackUrl || resolution.mediaType === 'page') {
      const prePartialFailure = bridgeGuard?.check();
      if (prePartialFailure) return probeDenied(prePartialFailure);
      return NextResponse.json(
        {
          ...buildProbePartial({
            message:
              resolution.error || '播放页已连通，等待播放时进一步解析媒体地址',
            failureKind: 'resolver',
            mediaType: resolution.mediaType,
            resolvedUrl: playbackUrl || resolution.resolvedUrl,
          }),
          originalUrl: resolution.originalUrl || rawUrl,
          playbackUrl,
          resolved: resolution.resolved,
          proxied,
        },
        {
          headers: {
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    let preferredMinHeight = 720;
    try {
      const config = await getConfig();
      preferredMinHeight = config.SiteConfig.PreferredMinHeight ?? 720;
      if (
        !internalPlaybackUrl &&
        source !== 'private_library' &&
        isLikelyHlsUrl(playbackUrl) &&
        ((bridge && resolution.referer) ||
          (shouldUseServerSideEpisodeProxy(config, request) &&
            !isSourceAdFilterDisabled(config, source)))
      ) {
        const proxiedUrl = buildFilterProxyUrl(
          request,
          playbackUrl,
          resolution.referer,
        );
        proxied = proxiedUrl !== playbackUrl;
        playbackUrl = proxiedUrl;
      }
    } catch {
      // Keep the resolved direct URL when config lookup fails.
    }

    const afterConfigFailure = bridgeGuard?.check();
    if (afterConfigFailure) return probeDenied(afterConfigFailure);

    const sample = searchParams.get('sample') === '1';
    const lightweight = searchParams.get('refresh') !== '1';
    const position = Number(searchParams.get('position'));
    const seconds = Number.isFinite(position) ? Math.max(0, position) : 0;
    if (!URL.canParse(playbackUrl, origin)) {
      return NextResponse.json(
        buildProbeFailure({
          message: '播放地址格式错误',
          failureKind: 'resolver',
        }),
        { status: 400 },
      );
    }
    const runProbe = async (
      targetUrl: string,
      targetReferer: string | undefined,
      targetMediaType: 'hls' | 'file' | 'page' | 'unknown',
      forceRefresh: boolean,
    ) => {
      const parsedTarget = new URL(targetUrl, origin);
      const canShare =
        source &&
        source !== 'private_library' &&
        !parsedTarget.pathname.startsWith('/api/private-library/') &&
        (parsedTarget.origin !== origin ||
          (parsedTarget.pathname === '/api/proxy/m3u8-filter' &&
            parsedTarget.searchParams.has('sig') &&
            !parsedTarget.searchParams
              .get('url')
              ?.includes('/api/private-library/')));
      const probeKey = canShare
        ? JSON.stringify([
            origin,
            source,
            targetUrl,
            targetReferer,
            targetMediaType,
            sample,
            lightweight,
            seconds,
          ])
        : '';
      const result = await playbackRuntime
        .probe(
          probeKey,
          searchParams.get('priority') === 'play',
          timeoutMs,
          (networkTimeoutMs, signal) =>
            probePlaybackUrl(targetUrl, {
              request,
              signal,
              timeoutMs: networkTimeoutMs,
              sample,
              lightweight,
              position: seconds,
              referer: targetReferer,
              mediaType: targetMediaType,
            }),
          forceRefresh,
          PROBE_QUEUE_WAIT_MS,
          deadline,
        )
        .catch(() =>
          buildProbePartial({
            message: '测速排队繁忙，未测网络，播放时继续验证',
            failureKind: 'timeout',
            mediaType: targetMediaType,
          }),
        );
      return { canShare, result };
    };

    let { canShare: share, result: probeResult } = await runProbe(
      playbackUrl,
      resolution.referer,
      resolution.mediaType,
      searchParams.get('refresh') === '1',
    );

    if (bridgeGuard) {
      const afterProbeFailure = await bridgeGuard.verify();
      if (afterProbeFailure) return probeDenied(afterProbeFailure);
    }

    // One refresh for an expired single-line URL. With multiple lines keep
    // trying *unvisited* alternatives under the original probe deadline.
    let lastRemaining = Infinity;
    while (
      bridge &&
      (probeResult.status === 'failed' ||
        (bridge.remainingLines &&
          probeResult.status === 'partial' &&
          'httpStatus' in probeResult &&
          probeResult.playable === false)) &&
      (lastRemaining === Infinity ||
        ((bridge.remainingLines ?? 0) > 0 &&
          (bridge.remainingLines ?? 0) < lastRemaining)) &&
      shouldRefreshBridgeMedia({
        rawUrl,
        remainingLines: bridge.remainingLines,
        status:
          'httpStatus' in probeResult ? probeResult.httpStatus : undefined,
        mediaErrorKind:
          'mediaErrorKind' in probeResult
            ? probeResult.mediaErrorKind
            : undefined,
        alreadyRefreshed,
      })
    ) {
      lastRemaining = bridge.remainingLines ?? 0;
      if (deadline.aborted) {
        return probeBridgeFailure({
          error: 'Bridge 媒体刷新超时或已取消',
          bridgeCode: 'timeout',
          failureKind: 'timeout',
        });
      }
      let refreshThrew = false;
      const refreshed = await resolveBridgeEpisode(rawUrl, {
        username,
        origin,
        signal: deadline,
        refresh: true,
        failedVersion: bridge.mediaVersion,
        auto,
        source,
        guard: bridgeGuard,
      }).catch(() => {
        refreshThrew = true;
        return null;
      });
      if (bridgeGuard) {
        const afterRefreshGuard = await bridgeGuard.verify();
        if (afterRefreshGuard) return probeDenied(afterRefreshGuard);
      }
      if (
        !refreshed ||
        refreshed.error ||
        refreshed.resolved !== true ||
        !refreshed.resolvedUrl ||
        !URL.canParse(refreshed.resolvedUrl, origin)
      ) {
        const aborted = deadline.aborted;
        return probeBridgeFailure({
          error:
            refreshed?.error ||
            (aborted
              ? 'Bridge 媒体刷新超时或已取消'
              : refreshThrew
                ? 'Bridge 媒体刷新异常'
                : 'Bridge 媒体刷新未返回有效地址'),
          bridgeCode:
            refreshed?.bridgeCode || (aborted ? 'timeout' : 'invalid'),
          bridgeReason: refreshed?.bridgeReason,
          attemptedLines: refreshed?.attemptedLines,
          failureKind:
            aborted || refreshed?.bridgeCode === 'timeout'
              ? 'timeout'
              : 'resolver',
        });
      }
      bridge = refreshed;
      resolution = refreshed;
      playbackUrl = refreshed.resolvedUrl;
      proxied = false;
      try {
        const config = await getConfig();
        if (
          source !== 'private_library' &&
          isLikelyHlsUrl(playbackUrl) &&
          (refreshed.referer ||
            (shouldUseServerSideEpisodeProxy(config, request) &&
              !isSourceAdFilterDisabled(config, source)))
        ) {
          const proxiedUrl = buildFilterProxyUrl(
            request,
            playbackUrl,
            refreshed.referer,
          );
          proxied = proxiedUrl !== playbackUrl;
          playbackUrl = proxiedUrl;
        }
      } catch {
        // Keep the refreshed direct URL when config lookup fails.
      }
      const afterRefreshConfigFailure = bridgeGuard?.check();
      if (afterRefreshConfigFailure)
        return probeDenied(afterRefreshConfigFailure);
      if (!URL.canParse(playbackUrl, origin)) {
        return probeBridgeFailure({
          error: 'Bridge 刷新后的播放地址格式错误',
          bridgeCode: 'invalid',
          failureKind: 'resolver',
        });
      }
      const rerun = await runProbe(
        playbackUrl,
        refreshed.referer,
        refreshed.mediaType,
        true,
      );
      share = rerun.canShare;
      probeResult = rerun.result;
      if (bridgeGuard) {
        const afterSecondProbeFailure = await bridgeGuard.verify();
        if (afterSecondProbeFailure)
          return probeDenied(afterSecondProbeFailure);
      }
    }

    // Final synchronous guard check with zero awaits before constructing response.
    const finalSyncFailure = bridgeGuard?.check();
    if (finalSyncFailure) return probeDenied(finalSyncFailure);

    if (share && probeResult.status === 'ok') {
      playbackRuntime.observe(
        source,
        normalizeResolutionLevel(probeResult.quality),
        false,
      );
    }
    const hints = playbackRuntime.hints(source);
    const effectiveTarget = selectEffectivePlaybackTarget({
      playbackUrl,
      resolvedUrl: probeResult.resolvedUrl,
      proxied,
    });

    return NextResponse.json(
      {
        ...probeResult,
        preferredMinHeight,
        cooling: hints.cooling,
        observedHeight: hints.observedHeight,
        originalUrl: resolution.originalUrl || rawUrl,
        playbackUrl: effectiveTarget.playbackUrl,
        resolvedUrl: effectiveTarget.resolvedUrl,
        mediaType: probeResult.mediaType || resolution.mediaType,
        resolved: resolution.resolved,
        proxied: effectiveTarget.proxied,
        contentType: resolution.contentType,
        referer: resolution.referer,
        ...(bridge?.mediaVersion ? { mediaVersion: bridge.mediaVersion } : {}),
      },
      {
        headers: {
          'Cache-Control': 'no-store',
        },
      },
    );
  } finally {
    bridgeGuard?.release();
  }
}
