'use client';

import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { PROBE_QUEUE_WAIT_MS } from '@/lib/playback-runtime';
import { measureHlsInBrowser } from '@/lib/player/browser-probe';
import {
  isClientDirectEnabled,
  isSamePlayerMedia,
  resolveDirectManifestUrl,
} from '@/lib/player/direct-manifest';
import { compatibleDuration, matchEpisode } from '@/lib/player/episode-match';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import {
  buildBetterSourceHintText,
  hasPreferredResolutionSource,
  pickNewMoreSources,
  pickTopSources,
  shouldRemindBetterSource,
} from '@/lib/player/more-sources';
import { selectImmediatePlaybackUrl } from '@/lib/player/playback-source';
import {
  adjustedBufferLength,
  createPlaybackEfficiencyDetector,
  createStallDetector,
  isSustainableBackup,
} from '@/lib/player/playback-stall';
import { preconnectManifest } from '@/lib/player/preconnect';
import {
  loadCachedSourceResults,
  pickCachedInitialSource,
  saveSourceProbeResult,
} from '@/lib/player/probe-cache';
import {
  clearSourceFailure,
  isSourceCoolingDown,
  recordPlaybackOutcome,
  recordSourceFailure,
  sortByPlaybackHistory,
  sortSourcesWithCooldown,
} from '@/lib/player/source-cooldown';
import {
  comparePlaybackMetrics,
  hasMeasuredMediaThroughput,
  isPlayableFallbackResult,
  isRetryableProbeResult,
  isVerifiedPlaybackResult,
  playbackPriority,
  rankBackupSources,
} from '@/lib/player/source-ranking';
import { applyThroughputHistory } from '@/lib/player/source-throughput';
import { type SearchResult } from '@/lib/types';
import {
  formatVideoLoadSpeed,
  type PlaybackMediaType,
  type VideoSourceFailureKind,
  type VideoSourceTestResult,
} from '@/lib/utils';
import {
  formatResolutionLabel,
  normalizeResolutionLevel,
} from '@/lib/video-quality';

import type { DecoPlayerHandle } from '@/components/player/types';

import { usePlaybackActivity } from './usePlaybackActivity';
import { isPrivateLibrarySource } from './usePlayPersistence';

export interface PlaybackResolveResponse {
  playbackUrl?: string;
  resolvedUrl?: string;
  originalUrl?: string;
  mediaType?: 'hls' | 'file' | 'page' | 'unknown';
  resolved?: boolean;
  proxied?: boolean;
  error?: string;
}

export interface PlaybackProbeResponse extends VideoSourceTestResult {
  playbackUrl?: string;
  originalUrl?: string;
  resolved?: boolean;
  proxied?: boolean;
  error?: string;
}

export type SourceProbeMode = 'idle' | 'auto' | 'manual';

export interface SourceProbeProgress {
  running: boolean;
  mode: SourceProbeMode;
  done: number;
  total: number;
}

export interface BetterSourceHint {
  source: string;
  id: string;
  title: string;
  text: string;
}

export interface MoreSourcesState {
  state: 'idle' | 'searching' | 'done' | 'error';
  added: number;
}

const SOURCE_PROBE_AUTO_CONCURRENCY = 3;
const SOURCE_PROBE_MANUAL_CONCURRENCY = 2;
const SOURCE_PROBE_TIMEOUT_MS = 5000;
const SOURCE_PROBE_MANUAL_TIMEOUT_MS = 10000;
// 首播优选：单个源的网络测速预算，以及首轮筛选最多等待多久。
// 首轮结束时还没测完的源不取消，留在后台测完，结果用于后续换源。
const INITIAL_PREFER_PROBE_TIMEOUT_MS = 6000;
const INITIAL_PREFER_MAX_WAIT_MS = 6000;
const INITIAL_PREFER_ACCEPTABLE_STARTUP_MS = 4000;
// 首个达标结果出来后，再等同一批并发候选这么久，按速度比较
const INITIAL_PREFER_COMPARE_MS = 1500;
// 服务端排队上限之外，再留一点地址解析的余量
const PROBE_CLIENT_GRACE_MS = PROBE_QUEUE_WAIT_MS + 1000;
const PLAYBACK_STARTUP_FAILOVER_MS = 12000;
// 首片仍在下载时最多再等这么多轮（每轮 PLAYBACK_STARTUP_FAILOVER_MS）
const PLAYBACK_STARTUP_SLOW_EXTENSIONS = 3;
const PLAYBACK_VISUAL_WATCHDOG_PROGRESS_SECONDS = 5;
const PLAYBACK_VISUAL_WATCHDOG_INTERVAL_MS = 1500;

export function getSourceProbeKey(source: Pick<SearchResult, 'source' | 'id'>) {
  return `${source.source}-${source.id}`;
}

function rankByHistoryAndQuality(
  sources: SearchResult[],
  results: Map<string, VideoSourceTestResult>,
) {
  const priority = (source: SearchResult) =>
    playbackPriority(results.get(getSourceProbeKey(source)));
  return sortByPlaybackHistory(sources).sort(
    (a, b) => priority(a) - priority(b),
  );
}

function getSourceProbeScopeKey(sources: SearchResult[], episodeIndex: number) {
  return `${episodeIndex}|${sources.map(getSourceProbeKey).join('|')}`;
}

function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError';
}

function inferFailureKind(
  result: VideoSourceTestResult,
): VideoSourceFailureKind | undefined {
  if (result.failureKind) return result.failureKind;
  const message = result.message || '';
  if (/超时/.test(message)) return 'timeout';
  if (/播放清单|manifest/i.test(message)) return 'manifest';
  if (/分片|frag/i.test(message)) return 'fragment';
  if (/解码|媒体|media/i.test(message)) return 'media';
  return result.hasError ? 'unknown' : undefined;
}

function normalizePlaybackErrorMessage(message: string | undefined): string {
  const raw = (message || '').trim();
  if (!raw) return '检测失败';
  if (/no media url/i.test(raw)) return '播放页中未找到可播放媒体地址';
  if (/timeout|timed out|abort/i.test(raw)) return '连接超时';
  if (/failed to fetch|fetch failed|network/i.test(raw)) {
    return '网络请求失败';
  }
  if (/manifest/i.test(raw)) return '播放清单不可访问或格式异常';
  if (/frag/i.test(raw)) return '媒体分片加载失败，源不稳定';
  if (/media/i.test(raw)) return '媒体格式不兼容或解码失败';
  if (/resolver|resolve/i.test(raw)) return '播放接口失效，地址解析失败';
  if (/invalid/i.test(raw)) return '播放地址无效';
  return raw;
}

function buildSourceProbeFailure(
  message: string,
  failureKind: VideoSourceFailureKind,
  extra: Partial<VideoSourceTestResult> = {},
): VideoSourceTestResult {
  return {
    quality: '未知',
    loadSpeed: '未知',
    pingTime: 0,
    hasError: true,
    status: 'failed',
    message: normalizePlaybackErrorMessage(message),
    failureKind,
    testedAt: Date.now(),
    ...extra,
  };
}

function buildSourceProbePartial(
  message: string,
  failureKind: VideoSourceFailureKind,
  extra: Partial<VideoSourceTestResult> = {},
): VideoSourceTestResult {
  return {
    quality: '未知',
    loadSpeed: '未知',
    pingTime: 0,
    hasError: false,
    status: 'partial',
    message,
    playable: false,
    failureKind,
    testedAt: Date.now(),
    ...extra,
  };
}

/** 和播放器走同一条路：能直连清单就直连，直连失败再经服务器代理 */
async function measureHlsWithPlayerRoute(url: string, signal: AbortSignal) {
  const direct = resolveDirectManifestUrl(url);
  return (
    (direct ? await measureHlsInBrowser(direct, signal) : null) ??
    (signal.aborted ? null : measureHlsInBrowser(url, signal))
  );
}

function unwrapDirectUrlFromM3u8Proxy(url: string): string | null {
  if (!url || typeof window === 'undefined') return null;
  try {
    const parsed = new URL(url, window.location.origin);
    if (
      parsed.pathname !== '/api/proxy/m3u8-filter' &&
      parsed.pathname !== '/api/proxy/m3u8'
    ) {
      return null;
    }

    const upstreamUrl = parsed.searchParams.get('url');
    if (!upstreamUrl || !/^https?:\/\//i.test(upstreamUrl)) return null;
    return upstreamUrl;
  } catch {
    return null;
  }
}

interface UseSourceProbingOptions {
  loading: boolean;
  detail: SearchResult | null;
  currentSource: string;
  currentId: string;
  currentEpisodeIndex: number;
  videoUrl: string;
  searchTitle: string;
  searchType: string;
  availableSources: SearchResult[];
  setAvailableSources: Dispatch<SetStateAction<SearchResult[]>>;
  currentSourceRef: MutableRefObject<string>;
  currentIdRef: MutableRefObject<string>;
  videoTitleRef: MutableRefObject<string>;
  videoYearRef: MutableRefObject<string>;
  detailRef: MutableRefObject<SearchResult | null>;
  currentEpisodeIndexRef: MutableRefObject<number>;
  playerRef: MutableRefObject<DecoPlayerHandle | null>;
  resumeTimeRef: MutableRefObject<number | null>;
  setVideoUrl: Dispatch<SetStateAction<string>>;
  setVideoLoadingStage: Dispatch<SetStateAction<'initing' | 'sourceChanging'>>;
  setIsVideoLoading: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  onSwitchSource: (
    newSource: string,
    newId: string,
    newTitle: string,
  ) => Promise<void>;
}

export function useSourceProbing({
  loading,
  detail,
  currentSource,
  currentId,
  currentEpisodeIndex,
  videoUrl,
  searchTitle,
  searchType,
  availableSources,
  setAvailableSources,
  currentSourceRef,
  currentIdRef,
  videoTitleRef,
  videoYearRef,
  detailRef,
  currentEpisodeIndexRef,
  playerRef,
  resumeTimeRef,
  setVideoUrl,
  setVideoLoadingStage,
  setIsVideoLoading,
  setError,
  showToast,
  onSwitchSource,
}: UseSourceProbingOptions) {
  const activity = usePlaybackActivity(playerRef, currentSource, videoUrl);
  // 当前页面累计收到的分片字节，起播超时据此区分「慢」和「断」
  const loadedBytesRef = useRef(0);
  const activityAddBytes = activity.addBytes;
  const addPlaybackBytes = useCallback(
    (size: number) => {
      loadedBytesRef.current += size;
      activityAddBytes(size);
    },
    [activityAddBytes],
  );
  // 「搜索更多源」（候选源扩大搜索）状态，每次进入页面只成功执行一次
  const [moreSources, setMoreSources] = useState<MoreSourcesState>({
    state: 'idle',
    added: 0,
  });
  const moreSourcesStateRef = useRef<'idle' | 'searching' | 'done' | 'error'>(
    'idle',
  );
  const moreSourcesAutoTriedRef = useRef(false);

  // 「发现更好的源」提示：每集每次进入页面最多一次
  const [betterSourceHint, setBetterSourceHint] =
    useState<BetterSourceHint | null>(null);
  const betterSourceHintEpisodesRef = useRef<Set<number>>(new Set());
  const availableSourcesRef = useRef<SearchResult[]>([]);

  // 当前集各播放源的统一测速结果，由首播优选、后台测速和手动测速共同维护。
  const [sourceVideoInfoMap, setSourceVideoInfoMap] = useState<
    Map<string, VideoSourceTestResult>
  >(new Map());
  const sourceVideoInfoMapRef = useRef<Map<string, VideoSourceTestResult>>(
    new Map(),
  );
  const [sourceTestingKeys, setSourceTestingKeys] = useState<Set<string>>(
    new Set(),
  );
  const [sourceProbeProgress, setSourceProbeProgress] =
    useState<SourceProbeProgress>({
      running: false,
      mode: 'idle',
      done: 0,
      total: 0,
    });
  const sourceProbeScopeRef = useRef('');
  const sourceProbeControllerRef = useRef<AbortController | null>(null);
  // 首播优选留在后台的测速；换集或离开页面时取消
  const preferProbeControllerRef = useRef<AbortController | null>(null);
  const inflightProbesRef = useRef<Map<string, Promise<VideoSourceTestResult>>>(
    new Map(),
  );
  const sourceProbeRunIdRef = useRef(0);
  const playbackFailureKeysRef = useRef<Set<string>>(new Set());
  const shortStallPenaltyRef = useRef<Set<string>>(new Set());
  const lastShortStallSwitchRef = useRef(0);
  const playbackCanPlayRef = useRef(false);
  const hlsRecoveryRef = useRef({ network: 0, media: 0 });
  const playbackStartupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const armPlaybackStartupTimerRef = useRef<(() => void) | null>(null);
  const playbackVisualWatchdogTimerRef = useRef<ReturnType<
    typeof setInterval
  > | null>(null);
  const directPlaybackRetryKeysRef = useRef<Set<string>>(new Set());
  const autoSwitchToNextVerifiedSourceRef = useRef<
    (
      reason: string,
      failureKind?: VideoSourceFailureKind,
      stalled?: boolean,
    ) => boolean
  >(() => false);
  const playbackUrlCacheRef = useRef<Map<string, string>>(new Map());
  const videoUrlResolveSeqRef = useRef(0);

  useEffect(() => {
    sourceVideoInfoMapRef.current = sourceVideoInfoMap;
  }, [sourceVideoInfoMap]);

  useEffect(() => () => preferProbeControllerRef.current?.abort(), []);

  useEffect(() => {
    availableSourcesRef.current = availableSources;
  }, [availableSources]);

  const resolvePlaybackSource = useCallback(
    async (
      rawUrl: string,
      sourceKey?: string,
      signal?: AbortSignal,
    ): Promise<PlaybackResolveResponse & { playbackUrl: string }> => {
      const trimmedUrl = (rawUrl || '').trim();
      if (!trimmedUrl) {
        return {
          playbackUrl: '',
          resolvedUrl: '',
          originalUrl: '',
          mediaType: 'unknown',
          resolved: false,
          error: '播放地址为空',
        };
      }

      const immediatePlayback = selectImmediatePlaybackUrl({
        rawUrl: trimmedUrl,
        sourceKey,
        currentSourceKey: currentSourceRef.current,
        cache: playbackUrlCacheRef.current,
        origin:
          typeof window !== 'undefined'
            ? window.location.origin
            : 'http://localhost',
      });
      if (immediatePlayback) {
        return {
          playbackUrl: immediatePlayback.url,
          resolvedUrl: immediatePlayback.url,
          originalUrl: trimmedUrl,
          mediaType: isLikelyHlsUrl(immediatePlayback.url) ? 'hls' : 'file',
          resolved:
            immediatePlayback.fromCache && immediatePlayback.url !== trimmedUrl,
        };
      }

      const cacheKey = `${sourceKey || currentSourceRef.current || ''}|${trimmedUrl}`;

      const params = new URLSearchParams();
      params.set('url', trimmedUrl);
      const effectiveSource = sourceKey || currentSourceRef.current;
      if (effectiveSource) params.set('source', effectiveSource);

      try {
        if (typeof window !== 'undefined') {
          const currentUrl = new URL(window.location.href);
          const adfilter = currentUrl.searchParams.get('adfilter');
          if (adfilter) params.set('adfilter', adfilter);
        }
      } catch {
        // ignore
      }

      try {
        const response = await fetch(`/api/playback/resolve?${params}`, {
          cache: 'no-store',
          signal,
        });
        if (!response.ok) {
          throw new Error(`播放地址解析失败：${response.status}`);
        }

        const payload = (await response.json()) as PlaybackResolveResponse;
        const resolvedUrl = payload.playbackUrl || payload.resolvedUrl || '';
        if (resolvedUrl && payload.mediaType !== 'page') {
          playbackUrlCacheRef.current.set(cacheKey, resolvedUrl);
          return {
            ...payload,
            playbackUrl: resolvedUrl,
            resolvedUrl,
            originalUrl: payload.originalUrl || trimmedUrl,
            mediaType:
              payload.mediaType ||
              (isLikelyHlsUrl(resolvedUrl) ? 'hls' : 'unknown'),
          };
        }

        return {
          ...payload,
          playbackUrl: resolvedUrl || trimmedUrl,
          resolvedUrl: resolvedUrl || payload.resolvedUrl || trimmedUrl,
          originalUrl: payload.originalUrl || trimmedUrl,
          mediaType: payload.mediaType || 'unknown',
          error: payload.error || '未解析到可播放媒体地址',
        };
      } catch (error) {
        if (!isAbortError(error)) {
          // eslint-disable-next-line no-console
          console.warn('Resolve playback url failed:', error);
        }
        if (isAbortError(error)) throw error;
      }

      return {
        playbackUrl: trimmedUrl,
        resolvedUrl: trimmedUrl,
        originalUrl: trimmedUrl,
        mediaType: isLikelyHlsUrl(trimmedUrl) ? 'hls' : 'unknown',
        resolved: false,
        error: '无法解析播放地址',
      };
    },
    [currentSourceRef],
  );

  const resolvePlaybackUrl = useCallback(
    async (
      rawUrl: string,
      sourceKey?: string,
      signal?: AbortSignal,
    ): Promise<string> => {
      const resolution = await resolvePlaybackSource(rawUrl, sourceKey, signal);
      return resolution.playbackUrl || resolution.resolvedUrl || rawUrl || '';
    },
    [resolvePlaybackSource],
  );

  const probePlaybackSourceOnServer = useCallback(
    async (
      rawUrl: string,
      sourceKey: string,
      timeoutMs: number,
      signal?: AbortSignal,
      position = 0,
      sample = false,
      priority?: 'play' | 'manual',
    ): Promise<PlaybackProbeResponse> => {
      const params = new URLSearchParams();
      params.set('url', rawUrl);
      params.set('timeoutMs', String(timeoutMs));
      if (priority === 'play') params.set('priority', 'play');
      if (priority === 'manual') params.set('refresh', '1');
      if (sample) params.set('sample', '1');
      if (position > 0) params.set('position', String(position));
      if (sourceKey) params.set('source', sourceKey);

      try {
        if (typeof window !== 'undefined') {
          const currentUrl = new URL(window.location.href);
          const adfilter = currentUrl.searchParams.get('adfilter');
          if (adfilter) params.set('adfilter', adfilter);
        }
      } catch {
        // ignore
      }

      const response = await fetch(`/api/playback/probe?${params}`, {
        cache: 'no-store',
        signal,
      });
      const payload = (await response.json().catch(() => null)) as
        | PlaybackProbeResponse
        | { error?: string }
        | null;

      if (!response.ok) {
        throw new Error(payload?.error || `播放源预检失败：${response.status}`);
      }

      return payload as PlaybackProbeResponse;
    },
    [],
  );

  const getSourceEpisodeUrl = useCallback(
    (source: SearchResult) => {
      if (!source.episodes || source.episodes.length === 0) return '';
      return (
        source.episodes[
          matchEpisode(
            source,
            currentEpisodeIndexRef.current,
            detailRef.current,
          )
        ] || ''
      );
    },
    [currentEpisodeIndexRef, detailRef],
  );

  const mergeSourceProbeResult = useCallback(
    (
      source: SearchResult,
      result: VideoSourceTestResult,
      options: { force?: boolean; episodeUrl?: string } = {},
    ) => {
      const sourceKey = getSourceProbeKey(source);
      const episodeUrl = options.episodeUrl ?? getSourceEpisodeUrl(source);
      if (episodeUrl) saveSourceProbeResult(source, episodeUrl, result);
      setSourceVideoInfoMap((prev) => {
        const next = new Map(prev);
        // 缓存占位只是实测前的参考，实测结果一律覆盖它
        const cachedPlaceholder = next.get(sourceKey)?.fromCache;
        const previous = cachedPlaceholder ? undefined : next.get(sourceKey);
        if (
          !options.force &&
          previous &&
          isVerifiedPlaybackResult(previous) &&
          result.hasError
        ) {
          sourceVideoInfoMapRef.current = next;
          return next;
        }
        if (
          !options.force &&
          previous &&
          hasMeasuredMediaThroughput(previous) &&
          !hasMeasuredMediaThroughput(result) &&
          result.status === 'partial'
        ) {
          sourceVideoInfoMapRef.current = next;
          return next;
        }
        next.set(sourceKey, result);
        sourceVideoInfoMapRef.current = next;
        return next;
      });
    },
    [getSourceEpisodeUrl],
  );

  const probePlaybackSource = useCallback(
    async (
      source: SearchResult,
      options: {
        force?: boolean;
        timeoutMs?: number;
        signal?: AbortSignal;
        track?: boolean;
        episodeUrl?: string;
        position?: number;
        sample?: boolean;
        /** 浏览器直连播放时，在浏览器里实测速度（只用于起播前和手动测速） */
        browser?: boolean;
      } = {},
    ): Promise<VideoSourceTestResult> => {
      const sourceKey = getSourceProbeKey(source);
      const {
        force = false,
        timeoutMs = SOURCE_PROBE_TIMEOUT_MS,
        signal,
        track = true,
      } = options;

      const cached = sourceVideoInfoMapRef.current.get(sourceKey);
      // 超时只说明当时没测完，下次自动测速要重新验证
      if (
        !force &&
        cached &&
        !cached.fromCache &&
        !isRetryableProbeResult(cached)
      ) {
        return cached;
      }
      const inflight = inflightProbesRef.current.get(sourceKey);
      if (!force && inflight) return inflight;

      const run = async (): Promise<VideoSourceTestResult> => {
        const probeController = new AbortController();
        const abortFromParent = () => probeController.abort();
        if (signal?.aborted) {
          probeController.abort();
        } else {
          signal?.addEventListener('abort', abortFromParent, { once: true });
        }
        // timeoutMs 是服务端的网络测速预算；客户端还要等服务端排队
        const probeTimer = setTimeout(
          () => probeController.abort(),
          timeoutMs + PROBE_CLIENT_GRACE_MS,
        );

        if (track) {
          setSourceTestingKeys((prev) => {
            const next = new Set(prev);
            next.add(sourceKey);
            return next;
          });
        }

        const episodeUrl = options.episodeUrl ?? getSourceEpisodeUrl(source);
        try {
          if (!episodeUrl) {
            const result = buildSourceProbeFailure('没有可用播放地址', 'empty');
            mergeSourceProbeResult(source, result, { force, episodeUrl });
            return result;
          }

          const browserProbe =
            options.browser &&
            isClientDirectEnabled() &&
            isLikelyHlsUrl(episodeUrl) &&
            !(
              window.location.protocol === 'https:' &&
              /^http:/i.test(episodeUrl)
            )
              ? measureHlsWithPlayerRoute(episodeUrl, probeController.signal)
              : Promise.resolve(null);
          const serverProbe = await probePlaybackSourceOnServer(
            episodeUrl,
            source.source,
            timeoutMs,
            probeController.signal,
            options.position,
            options.sample,
            !track ? 'play' : force ? 'manual' : undefined,
          );
          if (probeController.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }

          const playbackUrl =
            serverProbe.playbackUrl || serverProbe.resolvedUrl || '';
          const mediaType = (serverProbe.mediaType ||
            'unknown') as PlaybackMediaType;
          if (playbackUrl && mediaType !== 'page') {
            playbackUrlCacheRef.current.set(
              `${source.source}|${episodeUrl}`,
              playbackUrl,
            );
          }

          if (!playbackUrl || mediaType === 'page') {
            const result =
              serverProbe.status === 'partial' && !serverProbe.hasError
                ? ({
                    ...serverProbe,
                    resolvedUrl: playbackUrl || serverProbe.resolvedUrl,
                    mediaType,
                    failureKind: inferFailureKind(serverProbe) || 'resolver',
                  } as VideoSourceTestResult)
                : buildSourceProbeFailure(
                    serverProbe.message ||
                      serverProbe.error ||
                      '未解析到可播放媒体地址',
                    'resolver',
                    {
                      resolvedUrl: playbackUrl || serverProbe.resolvedUrl,
                      mediaType,
                    },
                  );
            mergeSourceProbeResult(source, result, { force, episodeUrl });
            return result;
          }

          const declared = normalizeResolutionLevel(
            source.resolution_level || source.resolution || source.quality_tag,
          );
          const measured = await browserProbe;
          const speedKBps = measured?.speedKBps ?? serverProbe.speedKBps;
          const throughput = applyThroughputHistory(
            {
              speedKBps,
              startupTimeMs:
                measured && !serverProbe.hasError
                  ? Math.round(measured.startupTimeMs)
                  : serverProbe.startupTimeMs,
            },
            source.source,
          );
          const result: VideoSourceTestResult = {
            ...serverProbe,
            ...(serverProbe.hasError ? {} : throughput),
            loadSpeed: serverProbe.hasError
              ? serverProbe.loadSpeed
              : formatVideoLoadSpeed(throughput.speedKBps),
            quality:
              !normalizeResolutionLevel(serverProbe.quality) && declared
                ? formatResolutionLabel(declared)
                : serverProbe.quality,
            resolvedUrl: playbackUrl,
            mediaType,
            failureKind: inferFailureKind(serverProbe),
          };
          mergeSourceProbeResult(source, result, { force, episodeUrl });
          return result;
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) {
            if (signal?.aborted) throw error;
            const result = buildSourceProbePartial(
              '预检超时，播放时继续验证',
              'timeout',
            );
            mergeSourceProbeResult(source, result, { force, episodeUrl });
            return result;
          }

          const result = buildSourceProbeFailure(
            error instanceof Error ? error.message : '检测失败',
            'unknown',
          );
          mergeSourceProbeResult(source, result, { force, episodeUrl });
          return result;
        } finally {
          clearTimeout(probeTimer);
          signal?.removeEventListener('abort', abortFromParent);
          if (track) {
            setSourceTestingKeys((prev) => {
              const next = new Set(prev);
              next.delete(sourceKey);
              return next;
            });
          }
        }
      };

      // 同一个源只跑一个测速，非强制的请求直接复用进行中的结果
      const promise = run();
      inflightProbesRef.current.set(sourceKey, promise);
      const release = () => {
        if (inflightProbesRef.current.get(sourceKey) === promise) {
          inflightProbesRef.current.delete(sourceKey);
        }
      };
      promise.then(release, release);
      return promise;
    },
    [getSourceEpisodeUrl, mergeSourceProbeResult, probePlaybackSourceOnServer],
  );

  const runSourceProbeQueue = useCallback(
    async (
      sources: SearchResult[],
      options: {
        mode: Exclude<SourceProbeMode, 'idle'>;
        force?: boolean;
        concurrency?: number;
        timeoutMs?: number;
      },
    ) => {
      sourceProbeControllerRef.current?.abort();

      if (sources.length === 0) {
        setSourceProbeProgress({
          running: false,
          mode: 'idle',
          done: 0,
          total: 0,
        });
        return;
      }

      const runId = ++sourceProbeRunIdRef.current;
      const controller = new AbortController();
      sourceProbeControllerRef.current = controller;
      const total = sources.length;
      let done = 0;
      let nextIndex = 0;
      const concurrency = Math.max(
        1,
        Math.min(options.concurrency || 2, sources.length),
      );

      setSourceProbeProgress({
        running: true,
        mode: options.mode,
        done: 0,
        total,
      });

      const updateProgress = () => {
        if (sourceProbeRunIdRef.current !== runId) return;
        setSourceProbeProgress({
          running: done < total && !controller.signal.aborted,
          mode: options.mode,
          done,
          total,
        });
      };

      const worker = async () => {
        while (!controller.signal.aborted) {
          const sourceIndex = nextIndex++;
          if (sourceIndex >= sources.length) return;

          const source = sources[sourceIndex];
          try {
            await probePlaybackSource(source, {
              force: options.force,
              sample: options.mode === 'manual',
              browser: options.mode === 'manual',
              timeoutMs: options.timeoutMs,
              signal: controller.signal,
            });
          } catch (error) {
            if (!isAbortError(error) && !controller.signal.aborted) {
              // eslint-disable-next-line no-console
              console.warn('Source probe failed:', error);
            }
          } finally {
            done += 1;
            updateProgress();
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      if (sourceProbeRunIdRef.current === runId) {
        setSourceProbeProgress({
          running: false,
          mode: options.mode,
          done: total,
          total,
        });
      }
    },
    [probePlaybackSource],
  );

  const handleManualSourceSpeedTest = useCallback(async () => {
    await runSourceProbeQueue(availableSources, {
      mode: 'manual',
      force: true,
      concurrency: SOURCE_PROBE_MANUAL_CONCURRENCY,
      timeoutMs: SOURCE_PROBE_MANUAL_TIMEOUT_MS,
    });
  }, [availableSources, runSourceProbeQueue]);

  // 搜索更多源：只搜候选源，匹配的新源追加到换源列表（不改后台配置、不换当前源）
  const searchMoreSources = useCallback(async () => {
    if (
      moreSourcesStateRef.current === 'searching' ||
      moreSourcesStateRef.current === 'done'
    ) {
      return;
    }
    const query = (searchTitle || videoTitleRef.current).trim();
    if (!query) return;

    const updateMoreSources = (
      state: 'idle' | 'searching' | 'done' | 'error',
      added = 0,
    ) => {
      moreSourcesStateRef.current = state;
      setMoreSources({ state, added });
    };
    updateMoreSources('searching');

    try {
      const response = await fetch(
        `/api/search?q=${encodeURIComponent(query)}&expand=1`,
      );
      if (!response.ok) {
        throw new Error('搜索失败');
      }
      const data = await response.json();
      const newSources = pickNewMoreSources(
        data.results || [],
        availableSourcesRef.current,
        {
          title: videoTitleRef.current,
          year: videoYearRef.current,
          searchType,
        },
      );
      if (newSources.length > 0) {
        availableSourcesRef.current = [
          ...availableSourcesRef.current,
          ...newSources,
        ];
        setAvailableSources(availableSourcesRef.current);
      }
      updateMoreSources('done', newSources.length);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('搜索更多源失败:', err);
      updateMoreSources('error');
    }
  }, [
    searchTitle,
    searchType,
    setAvailableSources,
    videoTitleRef,
    videoYearRef,
  ]);

  // 把当前这集的新鲜测速缓存作为占位放进测速结果（不覆盖已有结果），实测后会被覆盖
  const seedCachedProbeResults = useCallback(
    (sources: SearchResult[]) => {
      const cached = loadCachedSourceResults(
        sources,
        currentEpisodeIndexRef.current,
      );
      const next = new Map(sourceVideoInfoMapRef.current);
      let changed = false;
      cached.forEach((result, key) => {
        if (!next.has(key)) {
          next.set(key, result);
          changed = true;
        }
      });
      if (!changed) return;
      sourceVideoInfoMapRef.current = next;
      setSourceVideoInfoMap(next);
    },
    [currentEpisodeIndexRef],
  );

  // 播放源优选函数
  const preferBestSource = async (
    allSources: SearchResult[],
    candidates: SearchResult[],
    episodeIndex: number,
    position: number,
    history?: SearchResult,
    reference?: SearchResult,
    episodeTitle?: string,
    expectedDuration?: number,
  ): Promise<SearchResult> => {
    sourceProbeScopeRef.current = getSourceProbeScopeKey(
      allSources,
      episodeIndex,
    );
    const cached = pickCachedInitialSource(candidates, episodeIndex);
    const sources = sortByPlaybackHistory(
      Array.from(
        new Set([
          ...(history ? [history] : []),
          ...(cached ? [cached] : []),
          ...candidates,
        ]),
      ),
    );

    // 首轮快速筛选：首个可播结果到达后再给并发候选 INITIAL_PREFER_COMPARE_MS 比较时间，
    // 最多等 INITIAL_PREFER_MAX_WAIT_MS。到点后不再派发新的源，
    // 已在测的慢源不取消，留在后台测完，结果写入测速表供换源使用。
    const concurrency = Math.min(3, sources.length);
    preferProbeControllerRef.current?.abort();
    const controller = new AbortController();
    preferProbeControllerRef.current = controller;
    const allResults: Array<{
      source: SearchResult;
      testResult: VideoSourceTestResult;
    }> = [];
    let nextSourceIndex = 0;
    let hasAcceptableResult = false;
    let roundOver = false;
    let endRound: () => void = () => undefined;
    const roundEnded = new Promise<void>((resolve) => {
      endRound = () => {
        roundOver = true;
        resolve();
      };
    });
    let comparisonTimer: ReturnType<typeof setTimeout> | undefined;
    const deadlineTimer = setTimeout(endRound, INITIAL_PREFER_MAX_WAIT_MS);

    const incompatible = new Set<SearchResult>();
    const probeSource = async (source: SearchResult) => {
      const testResult = await probePlaybackSource(source, {
        force: true,
        timeoutMs: INITIAL_PREFER_PROBE_TIMEOUT_MS,
        signal: controller.signal,
        track: false,
        episodeUrl:
          source.episodes[
            matchEpisode(source, episodeIndex, reference, episodeTitle)
          ] || '',
        position,
        sample: true,
        browser: true,
      });
      if (
        !compatibleDuration(
          expectedDuration,
          testResult.durationSeconds,
          position,
        )
      ) {
        incompatible.add(source);
        return {
          source,
          testResult: buildSourceProbeFailure(
            '分片总时长与当前集不符',
            'media',
          ),
        };
      }
      return { source, testResult };
    };

    const runProbeWorker = async () => {
      while (!hasAcceptableResult && !roundOver && !controller.signal.aborted) {
        const sourceIndex = nextSourceIndex++;
        if (sourceIndex >= sources.length) return;

        try {
          const result = await probeSource(sources[sourceIndex]);
          if (roundOver) return;
          allResults.push(result);

          if (
            isVerifiedPlaybackResult(result.testResult) &&
            playbackPriority(result.testResult) === 0 &&
            (result.testResult.startupTimeMs ?? Number.POSITIVE_INFINITY) <=
              INITIAL_PREFER_ACCEPTABLE_STARTUP_MS
          ) {
            hasAcceptableResult = true;
            comparisonTimer ??= setTimeout(endRound, INITIAL_PREFER_COMPARE_MS);
            return;
          }
        } catch (error) {
          if (!isAbortError(error)) {
            // eslint-disable-next-line no-console
            console.warn('播放源优选探测失败:', error);
          }
        }
      }
    };

    await Promise.race([
      Promise.all(Array.from({ length: concurrency }, () => runProbeWorker())),
      roundEnded,
    ]);
    roundOver = true;
    clearTimeout(deadlineTimer);
    clearTimeout(comparisonTimer);

    // 优先使用取得媒体分片或明确进入可播状态的数据；没有强证据时，
    // 再使用清单/地址层面可达的候选，避免首片段慢导致盲退默认源。
    const verifiedResults = allResults.filter((result) =>
      isVerifiedPlaybackResult(result.testResult),
    );
    const selectableResults =
      verifiedResults.length > 0
        ? verifiedResults
        : allResults.filter((result) =>
            isPlayableFallbackResult(result.testResult),
          );

    if (selectableResults.length === 0) {
      // eslint-disable-next-line no-console
      console.warn('未找到可确认连通的播放源，使用默认播放源');
      const failed = new Set(
        allResults
          .filter((item) => item.testResult.hasError)
          .map((item) => item.source),
      );
      const fallback =
        sources.find((source) => !failed.has(source)) ||
        sources.find((source) => !incompatible.has(source));
      if (!fallback) throw new Error('候选源时长与当前集不符');
      return fallback;
    }

    const rankedResults = [...selectableResults].sort((a, b) =>
      comparePlaybackMetrics(a.testResult, b.testResult),
    );

    // 按实测指标选，冷却中的源排到最后；不再按失败次数重排同档源，
    // 否则同一个「从没失败过」的源会在所有视频里胜出。
    return sortSourcesWithCooldown(
      rankedResults.map((result) => result.source),
    )[0];
  };

  const availableSourceSignature = useMemo(
    () => availableSources.map(getSourceProbeKey).join('|'),
    [availableSources],
  );

  useEffect(() => {
    if (loading || availableSources.length === 0) return;

    const scopeKey = getSourceProbeScopeKey(
      availableSources,
      currentEpisodeIndex,
    );
    const previousScope = sourceProbeScopeRef.current;
    if (previousScope !== scopeKey) {
      sourceProbeScopeRef.current = scopeKey;
      // 只是在同一集后面追加了源（搜索更多源）时保留已有测速结果，只测新源
      const isAppendOnly =
        previousScope !== '' && scopeKey.startsWith(`${previousScope}|`);
      if (!isAppendOnly) {
        sourceProbeControllerRef.current?.abort();
        preferProbeControllerRef.current?.abort();
        sourceVideoInfoMapRef.current = new Map();
        setSourceVideoInfoMap(new Map());
        setSourceTestingKeys(new Set());
        setSourceProbeProgress({
          running: false,
          mode: 'idle',
          done: 0,
          total: availableSources.length,
        });
      }
    }

    seedCachedProbeResults(availableSources);
    void runSourceProbeQueue(availableSources, {
      mode: 'auto',
      force: false,
      concurrency: SOURCE_PROBE_AUTO_CONCURRENCY,
      timeoutMs: SOURCE_PROBE_TIMEOUT_MS,
    });

    return () => {
      sourceProbeControllerRef.current?.abort();
    };
  }, [
    availableSourceSignature,
    availableSources,
    currentEpisodeIndex,
    loading,
    runSourceProbeQueue,
    seedCachedProbeResults,
  ]);

  // 当前集所有源测完后（首轮、手动测速、搜索更多源后都会走到这里）：
  // 1. 没有「1080p 且够快」的源时，自动搜索一次更多源；
  // 2. 排名第一的源档位严格优于当前源时，提醒一次（不自动切换）。
  useEffect(() => {
    const progress = sourceProbeProgress;
    if (
      loading ||
      progress.running ||
      progress.mode === 'idle' ||
      progress.total === 0 ||
      progress.done < progress.total ||
      progress.total !== availableSources.length
    ) {
      return;
    }

    const topSource = rankByHistoryAndQuality(
      pickTopSources(
        availableSources,
        sourceVideoInfoMap,
        availableSources.length,
      ),
      sourceVideoInfoMap,
    )[0];
    const topResult = topSource
      ? sourceVideoInfoMap.get(getSourceProbeKey(topSource))
      : undefined;
    const isCurrentTop =
      topSource?.source === currentSource && topSource?.id === currentId;
    if (
      topSource &&
      topResult &&
      !isCurrentTop &&
      shouldRemindBetterSource({
        current: sourceVideoInfoMap.get(
          getSourceProbeKey({ source: currentSource, id: currentId }),
        ),
        top: topResult,
        alreadyHandled:
          betterSourceHintEpisodesRef.current.has(currentEpisodeIndex),
      })
    ) {
      betterSourceHintEpisodesRef.current.add(currentEpisodeIndex);
      setBetterSourceHint({
        source: topSource.source,
        id: topSource.id,
        title: topSource.title,
        text: buildBetterSourceHintText(topSource, topResult),
      });
    }

    if (
      moreSourcesAutoTriedRef.current ||
      hasPreferredResolutionSource(availableSources, sourceVideoInfoMap)
    ) {
      return;
    }
    moreSourcesAutoTriedRef.current = true;
    void searchMoreSources();
  }, [
    availableSources,
    currentEpisodeIndex,
    currentId,
    currentSource,
    loading,
    searchMoreSources,
    sourceProbeProgress,
    sourceVideoInfoMap,
  ]);

  // 换源列表里排名前 2 的源提前建立连接，切过去时少等一次握手
  useEffect(() => {
    pickTopSources(availableSources, sourceVideoInfoMap, 2).forEach((source) =>
      preconnectManifest(getSourceEpisodeUrl(source)),
    );
  }, [
    availableSources,
    sourceVideoInfoMap,
    currentEpisodeIndex,
    getSourceEpisodeUrl,
  ]);

  // 换集或换源后，旧的提示不再适用
  useEffect(() => {
    setBetterSourceHint(null);
  }, [currentEpisodeIndex, currentSource, currentId]);

  // 更新视频地址
  const updateVideoUrl = async (
    detailData: SearchResult | null,
    episodeIndex: number,
  ) => {
    if (
      !detailData ||
      !detailData.episodes ||
      episodeIndex >= detailData.episodes.length
    ) {
      setVideoUrl('');
      return;
    }
    const rawUrl = detailData?.episodes[episodeIndex] || '';
    if (!rawUrl) {
      setVideoUrl('');
      return;
    }

    const resolveSeq = ++videoUrlResolveSeqRef.current;
    const newUrl = await resolvePlaybackUrl(rawUrl, detailData.source);
    if (resolveSeq !== videoUrlResolveSeqRef.current) {
      return;
    }

    if (newUrl !== videoUrl) {
      setVideoUrl(newUrl);
    }
    // 换到的源和当前源是同一个媒体时，播放器不会重新加载，也就不会再触发
    // canplay / playing，「切换播放源...」遮罩只能在这里收起。
    if (isSamePlayerMedia(newUrl, videoUrl)) {
      setIsVideoLoading(false);
    }
  };

  // 当集数索引变化时自动更新视频地址
  useEffect(() => {
    void updateVideoUrl(detail, currentEpisodeIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, currentEpisodeIndex]);

  const retryCurrentSourceDirectly = (reason: string) => {
    const activeSource = currentSourceRef.current;
    const activeId = currentIdRef.current;
    const episodeIndex = currentEpisodeIndexRef.current;
    if (!activeSource || !activeId || isPrivateLibrarySource(activeSource)) {
      return false;
    }
    // 播放器已经先直连、失败再走代理；这里再换成裸直连地址会丢掉去广告和代理回退
    if (isClientDirectEnabled()) return false;

    const directUrl = unwrapDirectUrlFromM3u8Proxy(videoUrl);
    if (!directUrl || directUrl === videoUrl) return false;

    const retryKey = `${activeSource}-${activeId}-${episodeIndex}`;
    if (directPlaybackRetryKeysRef.current.has(retryKey)) return false;
    directPlaybackRetryKeysRef.current.add(retryKey);

    const rawEpisodeUrl =
      detailRef.current?.episodes?.[episodeIndex] ||
      detailRef.current?.episodes?.[0] ||
      '';
    if (rawEpisodeUrl) {
      playbackUrlCacheRef.current.set(
        `${activeSource}|${rawEpisodeUrl}`,
        directUrl,
      );
    }

    resumeTimeRef.current =
      playerRef.current?.currentTime || resumeTimeRef.current;
    setVideoLoadingStage('sourceChanging');
    setIsVideoLoading(true);
    showToast(`${reason}，正在尝试直连播放`, 'info');
    setVideoUrl(directUrl);
    return true;
  };

  const clearPlaybackVisualWatchdog = () => {
    if (playbackVisualWatchdogTimerRef.current) {
      clearInterval(playbackVisualWatchdogTimerRef.current);
      playbackVisualWatchdogTimerRef.current = null;
    }
  };

  const markPlaybackCanStart = () => {
    playbackCanPlayRef.current = true;
    if (playbackStartupTimerRef.current) {
      clearTimeout(playbackStartupTimerRef.current);
      playbackStartupTimerRef.current = null;
    }
  };

  const markPlaybackVisible = () => {
    markPlaybackCanStart();
    setIsVideoLoading(false);
    const video = playerRef.current?.video as HTMLVideoElement | undefined;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      clearPlaybackVisualWatchdog();
    }
  };

  const startPlaybackVisualWatchdog = () => {
    clearPlaybackVisualWatchdog();
    // 只累计真实推进的播放时间：缓冲、拖动、暂停期间没有画面不算编码问题。
    let lastPosition = Number.NaN;
    let advancedSeconds = 0;

    playbackVisualWatchdogTimerRef.current = setInterval(() => {
      const video = playerRef.current?.video as HTMLVideoElement | undefined;
      if (!video || video.paused || video.ended) return;

      if (video.videoWidth > 0 && video.videoHeight > 0) {
        clearPlaybackVisualWatchdog();
        return;
      }

      const position = video.currentTime || 0;
      const delta = position - lastPosition;
      lastPosition = position;
      if (video.seeking || video.readyState < 2) return;
      if (delta > 0 && delta <= 3 * (video.playbackRate || 1)) {
        advancedSeconds += delta;
      }
      if (advancedSeconds < PLAYBACK_VISUAL_WATCHDOG_PROGRESS_SECONDS) return;

      clearPlaybackVisualWatchdog();
      autoSwitchToNextVerifiedSourceRef.current(
        '当前源音频已播放但没有视频画面，可能是视频编码不兼容',
        'media',
      );
    }, PLAYBACK_VISUAL_WATCHDOG_INTERVAL_MS);
  };

  // 清理播放器相关的定时器和标记（播放器实例本身由 DecoPlayer 随组件卸载销毁）
  const cleanupPlayer = () => {
    if (playbackStartupTimerRef.current) {
      clearTimeout(playbackStartupTimerRef.current);
      playbackStartupTimerRef.current = null;
    }
    clearPlaybackVisualWatchdog();
    playbackCanPlayRef.current = false;
  };

  const getBackups = useCallback(() => {
    const index = currentEpisodeIndexRef.current;
    return rankByHistoryAndQuality(
      rankBackupSources(
        availableSourcesRef.current,
        sourceVideoInfoMapRef.current,
        index,
        getSourceProbeKey({
          source: currentSourceRef.current,
          id: currentIdRef.current,
        }),
        detailRef.current?.episodes?.[index],
        playbackFailureKeysRef.current,
        detailRef.current,
        playerRef.current?.duration,
        playerRef.current?.currentTime,
      ),
      sourceVideoInfoMapRef.current,
    );
  }, [
    currentEpisodeIndexRef,
    currentSourceRef,
    currentIdRef,
    detailRef,
    playerRef,
  ]);

  const retryCurrentSourceDirectlyRef = useRef(retryCurrentSourceDirectly);
  retryCurrentSourceDirectlyRef.current = retryCurrentSourceDirectly;
  // 回调可能随页面重渲染改变，检测窗口不应因此被重置。
  const shortStallCallbacksRef = useRef({ onSwitchSource, showToast });
  shortStallCallbacksRef.current = { onSwitchSource, showToast };

  useEffect(() => {
    if (playbackStartupTimerRef.current) {
      clearTimeout(playbackStartupTimerRef.current);
      playbackStartupTimerRef.current = null;
    }

    playbackCanPlayRef.current = false;
    hlsRecoveryRef.current = { network: 0, media: 0 };
    playbackFailureKeysRef.current.delete(
      `${currentSource}-${currentId}-${currentEpisodeIndex}`,
    );

    if (!videoUrl || loading || isPrivateLibrarySource(currentSource)) {
      armPlaybackStartupTimerRef.current = null;
      return;
    }

    let slowExtensions = 0;
    const loadedMark = () => {
      const video = playerRef.current?.video;
      const buffered = video?.buffered;
      const bufferedEnd =
        buffered && buffered.length ? buffered.end(buffered.length - 1) : 0;
      return loadedBytesRef.current + bufferedEnd;
    };
    const arm = (resetExtensions = true) => {
      if (playbackStartupTimerRef.current) {
        clearTimeout(playbackStartupTimerRef.current);
      }
      if (resetExtensions) slowExtensions = 0;
      const markAtArm = loadedMark();
      playbackStartupTimerRef.current = setTimeout(() => {
        if (playbackCanPlayRef.current) return;
        const player = playerRef.current;
        // 解析清单即可得到时长，只有取得媒体数据才算起播成功。
        if (!player?.video || player.video.readyState >= 2) return;

        // 还在收数据只是慢：保留播放器继续缓冲，不急着换源。
        if (
          loadedMark() > markAtArm &&
          slowExtensions < PLAYBACK_STARTUP_SLOW_EXTENSIONS
        ) {
          slowExtensions++;
          if (slowExtensions === 1) {
            shortStallCallbacksRef.current.showToast(
              '网络较慢，首片仍在加载，继续缓冲中',
              'info',
            );
          }
          arm(false);
          return;
        }

        const reason =
          loadedMark() > markAtArm
            ? '网络过慢，首片长时间未加载完成'
            : '首片加载超时，未收到媒体数据';
        if (retryCurrentSourceDirectlyRef.current(reason)) return;
        autoSwitchToNextVerifiedSourceRef.current(reason, 'timeout', true);
      }, PLAYBACK_STARTUP_FAILOVER_MS);
    };
    armPlaybackStartupTimerRef.current = () => arm();
    arm();

    const isStalled = createStallDetector();
    const isInefficient = createPlaybackEfficiencyDetector();
    let shortStallProbeRunning = false;
    let shortStallProbeInvalid = false;
    let lastPosition = 0;
    let movingSeconds = 0;
    let stable = false;
    let lowBufferTicks = 0;
    let pendingStall = false;
    let failedAt = -1;
    let verifiedBackup: string | undefined;
    let checkedPosition = -1;
    let adjusted:
      | { hls: NonNullable<DecoPlayerHandle['hls']>; base: number }
      | undefined;
    let autoBuffer = false;
    try {
      autoBuffer = !localStorage.getItem('playerBufferMode');
    } catch {
      /* 手动设置不可用 */
    }
    let nextCheck = 0;
    const checks = new AbortController();
    const stallTimer = setInterval(() => {
      const video = document.hidden ? undefined : playerRef.current?.video;
      if (
        shortStallProbeRunning &&
        (!video || video.paused || video.ended || video.seeking)
      ) {
        shortStallProbeInvalid = true;
      }
      if (video && !video.paused && !video.ended) {
        const delta = video.currentTime - lastPosition;
        if (
          !video.seeking &&
          delta > 0 &&
          delta <= 2 * video.playbackRate &&
          !stable
        ) {
          movingSeconds++;
          if (movingSeconds >= 60) {
            stable = true;
            clearSourceFailure(currentSource);
            shortStallPenaltyRef.current.delete(
              `${currentSource}-${currentId}-${currentEpisodeIndex}`,
            );
            recordPlaybackOutcome(currentSource, true);
          }
        }
        if (!video.seeking && delta <= 0 && !stable) movingSeconds = 0;
        lastPosition = video.currentTime;
        // 持续低缓冲时在当前位置复测至多两个备用源，避免与正常播放争抢带宽。
        if (
          (video.seeking || video.currentTime > 5) &&
          (video.seeking || video.readyState < 3) &&
          (!video.duration || video.duration - video.currentTime > 5)
        ) {
          lowBufferTicks++;
          if (
            lowBufferTicks >= 3 &&
            !adjusted &&
            autoBuffer &&
            playerRef.current?.hls?.config
          ) {
            const hls = playerRef.current.hls;
            const base = hls.config.maxBufferLength;
            adjusted = { hls, base };
            hls.config.maxBufferLength = adjustedBufferLength(base, true);
          }
          if (
            lowBufferTicks >= 3 &&
            (performance.now() >= nextCheck ||
              Math.abs(checkedPosition - video.currentTime) > 30)
          ) {
            checkedPosition = video.currentTime;
            verifiedBackup = undefined;
            nextCheck = performance.now() + 30000;
            for (const source of getBackups().slice(0, 2)) {
              void probePlaybackSource(source, {
                position: video.currentTime,
                force: true,
                track: false,
                signal: checks.signal,
              })
                .then((result) => {
                  if (
                    !checks.signal.aborted &&
                    isVerifiedPlaybackResult(result)
                  )
                    verifiedBackup = getSourceProbeKey(source);
                })
                .catch(() => undefined);
            }
          }
        } else {
          lowBufferTicks = 0;
        }
      } else {
        lowBufferTicks = 0;
      }
      if (isInefficient(video ?? undefined, performance.now()) && video) {
        const activeKey = `${currentSource}-${currentId}-${currentEpisodeIndex}`;
        if (!shortStallPenaltyRef.current.has(activeKey)) {
          shortStallPenaltyRef.current.add(activeKey);
          recordSourceFailure(currentSource);
          recordPlaybackOutcome(currentSource, false);
        }
        if (
          !shortStallProbeRunning &&
          !playbackFailureKeysRef.current.has(activeKey) &&
          Date.now() - lastShortStallSwitchRef.current >= 90000
        ) {
          const position = video.currentTime;
          const startedAt = performance.now();
          const playbackRate = video.playbackRate;
          const currentUrl =
            detailRef.current?.episodes?.[
              currentEpisodeIndexRef.current
            ]?.trim();
          const candidates = rankByHistoryAndQuality(
            availableSourcesRef.current.filter((source) => {
              const index = matchEpisode(
                source,
                currentEpisodeIndexRef.current,
                detailRef.current,
              );
              const url = source.episodes?.[index]?.trim();
              return Boolean(
                url &&
                url !== currentUrl &&
                !(source.source === currentSource && source.id === currentId) &&
                !isSourceCoolingDown(source.source) &&
                !playbackFailureKeysRef.current.has(
                  `${source.source}-${source.id}-${index}`,
                ),
              );
            }),
            sourceVideoInfoMapRef.current,
          ).slice(0, 2);
          if (candidates.length) {
            shortStallProbeRunning = true;
            shortStallProbeInvalid = false;
            void Promise.all([
              Promise.all(
                candidates.map(async (source) => ({
                  source,
                  result: await probePlaybackSource(source, {
                    position,
                    force: true,
                    sample: true,
                    track: false,
                    timeoutMs: 10000,
                    signal: checks.signal,
                  }),
                })),
              ),
              new Promise<void>((resolve) => setTimeout(resolve, 3000)),
            ])
              .then(([results]) => {
                const currentVideo = playerRef.current?.video;
                if (
                  checks.signal.aborted ||
                  shortStallProbeInvalid ||
                  playbackFailureKeysRef.current.has(activeKey) ||
                  document.hidden ||
                  !currentVideo ||
                  currentVideo.paused ||
                  currentVideo.ended ||
                  currentVideo.seeking ||
                  currentSourceRef.current !== currentSource ||
                  currentIdRef.current !== currentId ||
                  currentEpisodeIndexRef.current !== currentEpisodeIndex ||
                  Math.abs(currentVideo.currentTime - position) > 15 ||
                  currentVideo.playbackRate !== playbackRate ||
                  currentVideo.currentTime - position >=
                    ((performance.now() - startedAt) / 1000) *
                      playbackRate *
                      0.8 ||
                  Date.now() - lastShortStallSwitchRef.current < 90000
                )
                  return;
                const currentFingerprint = sourceVideoInfoMapRef.current.get(
                  getSourceProbeKey({ source: currentSource, id: currentId }),
                )?.mediaFingerprint;
                const best = results
                  .filter(
                    ({ result }) =>
                      !(
                        currentFingerprint &&
                        result.mediaFingerprint === currentFingerprint
                      ) &&
                      isSustainableBackup(result, currentVideo.playbackRate) &&
                      compatibleDuration(
                        currentVideo.duration,
                        result.durationSeconds,
                        currentVideo.currentTime,
                      ),
                  )
                  .sort((a, b) =>
                    comparePlaybackMetrics(a.result, b.result),
                  )[0];
                if (!best) return;
                playbackFailureKeysRef.current.add(activeKey);
                lastShortStallSwitchRef.current = Date.now();
                resumeTimeRef.current = currentVideo.currentTime;
                setVideoLoadingStage('sourceChanging');
                setIsVideoLoading(true);
                shortStallCallbacksRef.current.showToast(
                  `当前源反复卡顿，已切换到 ${best.source.source_name}`,
                  'info',
                );
                void shortStallCallbacksRef.current.onSwitchSource(
                  best.source.source,
                  best.source.id,
                  best.source.title,
                );
              })
              .catch(() => undefined)
              .finally(() => {
                shortStallProbeRunning = false;
              });
          }
        }
      }
      if (
        !video ||
        video.paused ||
        video.ended ||
        video.currentTime !== failedAt
      )
        pendingStall = false;
      const ready = Boolean(
        verifiedBackup &&
        video &&
        Math.abs(checkedPosition - video.currentTime) <= 3 &&
        getBackups().some(
          (source) => getSourceProbeKey(source) === verifiedBackup,
        ),
      );
      if (
        isStalled(video ?? undefined, performance.now(), ready) ||
        (pendingStall && getBackups().length > 0)
      ) {
        failedAt = video?.currentTime ?? -1;
        pendingStall = !autoSwitchToNextVerifiedSourceRef.current(
          video?.seeking ? '跳转后 10 秒仍无法播放' : '当前源播放进度持续停滞',
          'fragment',
          true,
        );
      }
    }, 1000);

    return () => {
      if (adjusted) adjusted.hls.config.maxBufferLength = adjusted.base;
      checks.abort();
      clearInterval(stallTimer);
      armPlaybackStartupTimerRef.current = null;
      if (playbackStartupTimerRef.current) {
        clearTimeout(playbackStartupTimerRef.current);
        playbackStartupTimerRef.current = null;
      }
    };
  }, [
    currentEpisodeIndex,
    currentId,
    currentSource,
    loading,
    playerRef,
    currentEpisodeIndexRef,
    currentIdRef,
    currentSourceRef,
    detailRef,
    resumeTimeRef,
    setIsVideoLoading,
    setVideoLoadingStage,
    getBackups,
    probePlaybackSource,
    videoUrl,
  ]);

  useEffect(() => {
    autoSwitchToNextVerifiedSourceRef.current = (
      reason: string,
      failureKind: VideoSourceFailureKind = 'fragment',
      stalled = false,
    ) => {
      const activeSource = currentSourceRef.current;
      const activeId = currentIdRef.current;
      const episodeIndex = currentEpisodeIndexRef.current;
      if (!activeSource || !activeId || isPrivateLibrarySource(activeSource)) {
        return false;
      }

      const currentFailureKey = `${activeSource}-${activeId}-${episodeIndex}`;
      if (playbackFailureKeysRef.current.has(currentFailureKey)) {
        return false;
      }
      playbackFailureKeysRef.current.add(currentFailureKey);
      if (reason !== '手动切换播放源') {
        activity.failure.current();
        recordSourceFailure(activeSource);
        recordPlaybackOutcome(activeSource, false);
      }

      const currentDetail = availableSources.find(
        (source) => source.source === activeSource && source.id === activeId,
      );
      if (currentDetail) {
        mergeSourceProbeResult(
          currentDetail,
          buildSourceProbeFailure(reason, failureKind, {
            resolvedUrl: videoUrl,
            mediaType: isLikelyHlsUrl(videoUrl) ? 'hls' : 'unknown',
            // 保留指纹，换源时跳过同一服务器上的同一视频
            mediaFingerprint: sourceVideoInfoMapRef.current.get(
              getSourceProbeKey(currentDetail),
            )?.mediaFingerprint,
          }),
          { force: true },
        );
      }

      const nextSource = getBackups()[0];
      if (!nextSource) {
        setIsVideoLoading(false);
        if (stalled) {
          // 保留播放器继续缓冲，也允许后续致命错误重新选择备用源。
          playbackFailureKeysRef.current.delete(currentFailureKey);
          showToast(`${reason}，暂无可用备用源，继续缓冲`, 'info');
          return false;
        }
        setError(reason || '当前播放源不可用，暂无已验证可播放的备用源');
        return false;
      }

      const currentPlayTime = playerRef.current?.currentTime || 0;
      if (currentPlayTime > 1) {
        resumeTimeRef.current = currentPlayTime;
      }
      setVideoLoadingStage('sourceChanging');
      setIsVideoLoading(true);
      showToast(
        `当前源播放失败，已自动切换到 ${nextSource.source_name}`,
        'info',
      );
      void onSwitchSource(nextSource.source, nextSource.id, nextSource.title);
      return true;
    };
  });

  return {
    addPlaybackBytes,
    moreSources,
    betterSourceHint,
    setBetterSourceHint,
    sourceVideoInfoMap,
    sourceTestingKeys,
    sourceProbeProgress,
    playbackCanPlayRef,
    hlsRecoveryRef,
    armPlaybackStartupTimerRef,
    autoSwitchToNextVerifiedSourceRef,
    handleManualSourceSpeedTest,
    searchMoreSources,
    preferBestSource,
    retryCurrentSourceDirectly,
    clearPlaybackVisualWatchdog,
    markPlaybackCanStart,
    markPlaybackVisible,
    startPlaybackVisualWatchdog,
    cleanupPlayer,
  };
}
