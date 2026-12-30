'use client';
/* eslint-disable react-hooks/exhaustive-deps */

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
import {
  compatibleDuration,
  mapResumePosition,
  matchEpisode,
} from '@/lib/player/episode-match';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { pickNewMoreSources, pickTopSources } from '@/lib/player/more-sources';
import {
  PLAYBACK_SEARCH_DEFAULTS,
  type PlaybackIntentKind,
  PlaybackProbeQueue,
  type PlaybackSearchBudget,
  playbackSessionKey,
  type RecoveryTransaction,
  shouldPauseSourceSearch,
  type SourceSwitchResult,
  untilAborted,
  type VerifiedSwitchTarget,
} from '@/lib/player/playback-session';
import { selectImmediatePlaybackUrl } from '@/lib/player/playback-source';
import {
  adjustedBufferLength,
  createPlaybackEfficiencyDetector,
  createStallDetector,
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
  isSustainableQuality,
  isVerifiedPlaybackResult,
  playbackPriority,
  rankBackupSources,
} from '@/lib/player/source-ranking';
import { applyThroughputHistory } from '@/lib/player/source-throughput';
import { hasVideoFrame } from '@/lib/player/video-frame';
import {
  isAutoSelectable,
  isBridgeEpisodeUrl,
  isBridgeSourceKey,
  isUserSelectedSource,
  type MediaErrorKind,
  shouldKeepUserSelectedBridge,
  shouldRefreshBridgeMedia,
} from '@/lib/tvbox/bridge-policy';
import { isTvboxFirstClient } from '@/lib/tvbox/search-mode';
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
  mediaVersion?: string;
  remainingLines?: number;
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
  searched?: number;
  budget?: number;
  round?: number;
  reason?: string;
}

const SOURCE_PROBE_AUTO_CONCURRENCY = 2;
const BRIDGE_REFRESH_BURST_MAX = 4;
const BRIDGE_REFRESH_BURST_WINDOW_MS = 10_000;
const MAX_SUPERSEDED_BRIDGE_URLS = 16;

function normalizeBridgeMediaUrl(raw?: string): string {
  if (!raw) return '';
  try {
    const origin =
      typeof window !== 'undefined'
        ? window.location.origin
        : 'http://bridge.invalid';
    const parsed = new URL(raw.trim(), origin);
    if (
      parsed.pathname === '/api/proxy/m3u8-filter' ||
      parsed.pathname === '/api/proxy/m3u8-asset' ||
      parsed.pathname === '/api/proxy/m3u8'
    ) {
      const inner = parsed.searchParams.get('url');
      if (inner) return inner.trim().split('#')[0];
    }
    return parsed.href.split('#')[0];
  } catch {
    return raw.trim().split('#')[0];
  }
}

function bridgeMediaDirPrefix(normalizedUrl: string): string {
  if (!normalizedUrl) return '';
  try {
    const parsed = new URL(normalizedUrl);
    const idx = parsed.pathname.lastIndexOf('/');
    return idx >= 0
      ? `${parsed.origin}${parsed.pathname.slice(0, idx + 1)}`
      : parsed.origin;
  } catch {
    return '';
  }
}
/** One forced Bridge re-resolution; spent from the following recovery budget. */
const BRIDGE_REFRESH_TIMEOUT_MS = 5000;
const SOURCE_PROBE_MANUAL_CONCURRENCY = 2;
const SOURCE_PROBE_TIMEOUT_MS = 5000;
const SOURCE_PROBE_MANUAL_TIMEOUT_MS = 10000;
// 首播优选：单个源的网络测速预算，以及首轮筛选最多等待多久。
// 首轮结束时还没测完的源不取消，留在后台测完，结果用于后续换源。
const INITIAL_PREFER_PROBE_TIMEOUT_MS = 6000;
const INITIAL_PREFER_MAX_WAIT_MS = PLAYBACK_SEARCH_DEFAULTS.preferredStartupMs;
const INITIAL_PREFER_ACCEPTABLE_STARTUP_MS = 4000;
// 首个达标结果出来后，再等同一批并发候选这么久，按速度比较
const INITIAL_PREFER_COMPARE_MS = 1500;
// 服务端排队上限之外，再留一点地址解析的余量
const PROBE_CLIENT_GRACE_MS = PROBE_QUEUE_WAIT_MS + 1000;
const PLAYBACK_STARTUP_FAILOVER_MS = PLAYBACK_SEARCH_DEFAULTS.startupBudgetMs;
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

export interface InitialPlaybackPreference {
  reference?: SearchResult;
  episodeIndex: number;
  episodeTitle?: string;
  position: number;
  expectedDuration?: number;
}

interface UseSourceProbingOptions {
  loading: boolean;
  intent?: {
    generation: number;
    kind: PlaybackIntentKind;
    preference?: InitialPlaybackPreference;
    userSelectedTarget?: { source: string; id: string };
  };
  intentRef?: MutableRefObject<{
    generation: number;
    kind: PlaybackIntentKind;
    userSelectedTarget?: { source: string; id: string };
  }>;
  getPlaybackPosition?: () => { position: number; duration: number };
  resetProgress?: (position: number, duration: number) => void;
  optimizationEnabled?: boolean;
  searchBudgetRef?: MutableRefObject<PlaybackSearchBudget>;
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
    target?: SearchResult,
    signal?: AbortSignal,
    position?: number,
    episodeIndex?: number,
  ) => Promise<SourceSwitchResult>;
}

export function useSourceProbing({
  loading,
  intent,
  intentRef,
  getPlaybackPosition,
  resetProgress,
  optimizationEnabled = true,
  searchBudgetRef,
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
  const publishedMedia = useRef<
    | {
        generation: number;
        source: string;
        id: string;
        index: number;
        url: string;
        mediaVersion?: string;
        remainingLines?: number;
      }
    | undefined
  >(undefined);
  const publicationForActivity = publishedMedia.current;
  const activity = usePlaybackActivity(
    playerRef,
    currentSource,
    videoUrl,
    detail?.episodes?.[currentEpisodeIndex],
    currentEpisodeIndex,
    publicationForActivity &&
      publicationForActivity.source === currentSource &&
      (!intentRef ||
        publicationForActivity.generation === intentRef.current.generation) &&
      publicationForActivity.id === currentId &&
      publicationForActivity.index === currentEpisodeIndex &&
      publicationForActivity.url === videoUrl
      ? publicationForActivity.mediaVersion
      : undefined,
  );
  const [playbackQuality, setPlaybackQuality] = useState<
    Partial<VideoSourceTestResult>
  >({});
  const fragments = useRef<
    Array<{
      bytes: number;
      ms: number;
      bitrate: number;
      failed: boolean;
      at: number;
    }>
  >([]);
  const recordPlaybackFragment = (
    bytes: number,
    ms: number,
    bitrate: number,
    failed = false,
  ) => {
    if (!failed && (!(bytes > 0) || !(ms > 0))) return;
    fragments.current.push({
      bytes,
      ms,
      bitrate,
      failed,
      at: performance.now(),
    });
    if (fragments.current.length > 24) fragments.current.shift();
  };
  useEffect(() => {
    fragments.current = [];
    setPlaybackQuality({});
  }, [videoUrl, currentSource, currentId]);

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
  const moreSourcesControllerRef = useRef<AbortController | null>(null);
  const moreSourcesGenerationRef = useRef(0);
  const moreSourcesOffsetRef = useRef(0);
  // Standbys already discovered for a different episode stay idle when a
  // TVBox episode is playing. The recovery transaction can still use them.
  const backgroundCandidate = (source: SearchResult) =>
    isAutoSelectable(source) &&
    (!isTvboxFirstClient() ||
      !isBridgeSourceKey(currentSourceRef.current) ||
      isBridgeSourceKey(source.source));
  const searchedSiteCount = () =>
    searchBudgetRef?.current.searched ?? moreSourcesOffsetRef.current;
  const searchListeners = useRef(new Set<() => void>());
  const sessionScope = intent?.generation ?? currentEpisodeIndex;
  const moreSourcesExhaustedRef = useRef(false);
  useEffect(() => {
    moreSourcesGenerationRef.current += 1;
    moreSourcesControllerRef.current?.abort();
    probeQueueRef.current?.cancelAll();
    moreSourcesStateRef.current = 'idle';
    moreSourcesOffsetRef.current = searchBudgetRef?.current.offset || 0;
    moreSourcesExhaustedRef.current = false;
    setMoreSources({
      state: 'idle',
      added: 0,
      searched: searchedSiteCount(),
      budget: PLAYBACK_SEARCH_DEFAULTS.maxSites,
      round: 0,
    });
    return () => moreSourcesControllerRef.current?.abort();
  }, [sessionScope, searchTitle]);

  // 「发现更好的源」提示：每集每次进入页面最多一次
  const [betterSourceHint, setBetterSourceHint] =
    useState<BetterSourceHint | null>(null);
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
  const probeQueueRef = useRef<PlaybackProbeQueue<SearchResult> | null>(null);
  if (!probeQueueRef.current) {
    probeQueueRef.current = new PlaybackProbeQueue<SearchResult>(
      PLAYBACK_SEARCH_DEFAULTS.backgroundProbeConcurrency,
    );
  }
  const sourceProbeScopeRef = useRef('');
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
  const hlsRecoveryRef = useRef({ media: 0 });
  const playbackStartupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const armPlaybackStartupTimerRef = useRef<(() => void) | null>(null);
  const playbackVisualWatchdogTimerRef = useRef<ReturnType<
    typeof setInterval
  > | null>(null);
  const bridgeRefreshKeysRef = useRef<Set<string>>(new Set());
  const supersededBridgeVersionsRef = useRef<Set<string>>(new Set());
  const supersededBridgeUrlsRef = useRef<Array<{ url: string; dir: string }>>(
    [],
  );
  const bridgeRefreshHistoryRef = useRef<number[]>([]);
  // A recovery that follows a failed Bridge refresh keeps the refresh's start
  // as its own, so the refresh is spent from the same 18 s budget.
  const recoveryStartRef = useRef<number | undefined>(undefined);
  const autoSwitchToNextVerifiedSourceRef = useRef<
    (
      reason: string,
      failureKind?: VideoSourceFailureKind,
      stalled?: boolean,
    ) => boolean
  >(() => false);
  const playbackUrlCacheRef = useRef<Map<string, string>>(new Map());
  const videoUrlResolveSeqRef = useRef(0);
  const recoveryRef = useRef<RecoveryTransaction | null>(null);
  const recoveryGenerationRef = useRef(0);
  const terminalRecoveryGeneration = useRef(-1);
  const transactionSequence = useRef(0);
  const recoveryAttemptController = useRef<AbortController | null>(null);
  const recoveryMediaRef = useRef<
    { target?: VerifiedSwitchTarget; url: string; playing: boolean } | undefined
  >(undefined);
  const activeBridgeRefreshRef = useRef<{
    generation: number;
    pageGeneration?: number;
    source: string;
    id: string;
    episodeIndex: number;
    startedAt: number;
    deadline: number;
    phase: 'resolving' | 'confirming';
    publishedUrl?: string;
    playing: boolean;
    userSeek?: { position: number; duration: number };
    controller: AbortController;
    deadlineTimer: ReturnType<typeof setTimeout>;
    confirmTimer?: ReturnType<typeof setInterval>;
  } | null>(null);
  const clearActiveBridgeRefresh = (clearBudget = false) => {
    const active = activeBridgeRefreshRef.current;
    if (active) {
      clearTimeout(active.deadlineTimer);
      if (active.confirmTimer) clearInterval(active.confirmTimer);
      active.controller.abort();
      activeBridgeRefreshRef.current = null;
    }
    if (clearBudget) {
      recoveryStartRef.current = undefined;
    }
  };
  const notifyBridgeRefreshUserSeek = (seek: {
    position: number;
    duration: number;
  }) => {
    if (activeBridgeRefreshRef.current) {
      activeBridgeRefreshRef.current.userSeek = seek;
    }
  };
  const markRecoveryPlaying = () => {
    if (ownsPublishedMedia()) {
      const media = recoveryMediaRef.current;
      if (
        media &&
        media.target === recoveryRef.current?.activeTarget &&
        media.url === videoUrl
      ) {
        media.playing = true;
      }
      const refresh = activeBridgeRefreshRef.current;
      if (
        refresh &&
        refresh.phase === 'confirming' &&
        refresh.publishedUrl === videoUrl
      ) {
        refresh.playing = true;
      }
    }
  };
  // A URL can repeat across generations (1 → 2 → 1). Bind callbacks to
  // the actual publication, including retries within a single intent.
  const publication = useRef(0);
  const [mediaCycle, setMediaCycle] = useState(0);
  const ownsPublishedMedia = () => {
    if (!intentRef) return true;
    const media = publishedMedia.current;
    return (
      !!media &&
      media.generation === intentRef.current.generation &&
      media.source === currentSourceRef.current &&
      media.id === currentIdRef.current &&
      media.index === currentEpisodeIndexRef.current &&
      media.url === videoUrl
    );
  };
  const publishPrivateAudio = useCallback(
    (url: string) => {
      const media = publishedMedia.current;
      if (
        media &&
        isPrivateLibrarySource(media.source) &&
        media.generation === intentRef?.current.generation &&
        url !== media.url
      ) {
        publishedMedia.current = { ...media, url };
        setMediaCycle(++publication.current);
      }
      setVideoUrl(url);
    },
    [intentRef, setVideoUrl],
  );
  const recoveryTargetFailure = useRef<(() => void) | null>(null);
  const switchTargetRef = useRef<VerifiedSwitchTarget | null>(null);
  const latestSwitch = useRef(onSwitchSource);
  const episodePreferenceKeyRef = useRef<number | undefined>(undefined);
  const [recoveryDiagnostic, setRecoveryDiagnostic] = useState({
    transactionId: 0,
    phase: 'idle',
    elapsedMs: 0,
    positionDelta: 0,
    failure: '',
  });
  latestSwitch.current = onSwitchSource;
  const closeRecovery = (transaction: RecoveryTransaction) => {
    if (recoveryRef.current !== transaction) return;
    recoveryRef.current = null;
    switchTargetRef.current = null;
    recoveryTargetFailure.current = null;
    transaction.controller.abort();
  };

  useEffect(() => {
    recoveryGenerationRef.current += 1;
    sourceProbeRunIdRef.current += 1;
    clearActiveBridgeRefresh(true);
    bridgeRefreshKeysRef.current.clear();
    supersededBridgeVersionsRef.current.clear();
    supersededBridgeUrlsRef.current = [];
    bridgeRefreshHistoryRef.current = [];
    setSourceTestingKeys(new Set());
    sourceVideoInfoMapRef.current = new Map();
    setSourceVideoInfoMap(new Map());
    videoUrlResolveSeqRef.current += 1;
    playbackFailureKeysRef.current.clear();
    preferProbeControllerRef.current?.abort();
    return () => {
      recoveryGenerationRef.current += 1;
      clearActiveBridgeRefresh(true);
      bridgeRefreshKeysRef.current.clear();
      supersededBridgeVersionsRef.current.clear();
      supersededBridgeUrlsRef.current = [];
      bridgeRefreshHistoryRef.current = [];
      if (recoveryRef.current) closeRecovery(recoveryRef.current);
    };
  }, [sessionScope, searchTitle]);

  useEffect(
    () => () => {
      publishedMedia.current = undefined;
      clearActiveBridgeRefresh(true);
      bridgeRefreshKeysRef.current.clear();
      supersededBridgeVersionsRef.current.clear();
      supersededBridgeUrlsRef.current = [];
      bridgeRefreshHistoryRef.current = [];
      preferProbeControllerRef.current?.abort();
    },
    [],
  );

  useEffect(() => {
    availableSourcesRef.current = availableSources;
    searchListeners.current.forEach((listener) => listener());
  }, [availableSources]);

  const resolvePlaybackSource = useCallback(
    async (
      rawUrl: string,
      sourceKey?: string,
      signal?: AbortSignal,
      /** Bridge only: skip the server's short-lived address (refused media). */
      mediaRefresh = false,
      /** Automatic path: server re-checks current autoRecovery policy. */
      auto = false,
      /** Version token of the refused Bridge media address being refreshed. */
      failedVersion?: string,
    ): Promise<PlaybackResolveResponse & { playbackUrl: string }> => {
      const trimmedUrl = (rawUrl || '').trim();
      // Bridge references are never media: never cached here, never played raw.
      const bridgeReference = isBridgeEpisodeUrl(trimmedUrl);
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

      const immediatePlayback = bridgeReference
        ? null
        : selectImmediatePlaybackUrl({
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
      if (bridgeReference && mediaRefresh) params.set('mediaRefresh', '1');
      if (bridgeReference && mediaRefresh && failedVersion) {
        params.set('failedVersion', failedVersion);
      }
      if (bridgeReference && auto) params.set('auto', '1');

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
        if (!response.ok && !bridgeReference) {
          throw new Error(`播放地址解析失败：${response.status}`);
        }

        const payload = (await response.json()) as PlaybackResolveResponse;
        const resolvedUrl = payload.playbackUrl || payload.resolvedUrl || '';
        if (bridgeReference && (!response.ok || payload.error || !resolvedUrl))
          return {
            ...payload,
            playbackUrl: '',
            resolvedUrl: '',
            originalUrl: trimmedUrl,
            mediaType: 'unknown',
            resolved: false,
            error: payload.error || '无法解析 Bridge 集数',
          };
        if (resolvedUrl && payload.mediaType !== 'page') {
          if (!bridgeReference)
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

      if (bridgeReference)
        return {
          playbackUrl: '',
          resolvedUrl: '',
          originalUrl: trimmedUrl,
          mediaType: 'unknown',
          resolved: false,
          error: '无法解析 Bridge 集数',
        };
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

  const probePlaybackSourceOnServer = useCallback(
    async (
      rawUrl: string,
      sourceKey: string,
      timeoutMs: number,
      signal?: AbortSignal,
      position = 0,
      sample = false,
      priority?: 'play' | 'manual',
      auto = false,
    ): Promise<PlaybackProbeResponse> => {
      const params = new URLSearchParams();
      params.set('url', rawUrl);
      // The server re-checks automatic eligibility of Bridge sources.
      if (auto) params.set('auto', '1');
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
      const next = new Map(sourceVideoInfoMapRef.current);
      const previous = next.get(sourceKey);
      const evidence = previous?.fromCache ? undefined : previous;
      let selected = result;
      if (evidence?.evidenceSource === 'browser' && !result.hasError) {
        if (evidence.mediaFingerprint || !result.mediaFingerprint) return;
        selected = { ...evidence, mediaFingerprint: result.mediaFingerprint };
      } else if (
        !options.force &&
        evidence &&
        ((isVerifiedPlaybackResult(evidence) && result.hasError) ||
          (hasMeasuredMediaThroughput(evidence) &&
            !hasMeasuredMediaThroughput(result) &&
            result.status === 'partial'))
      ) {
        return;
      }
      next.set(sourceKey, selected);
      sourceVideoInfoMapRef.current = next;
      setSourceVideoInfoMap(next);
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
        /** Automatic selection (not a source the user picked). */
        auto?: boolean;
      } = {},
    ): Promise<VideoSourceTestResult> => {
      const sourceKey = getSourceProbeKey(source);
      const probeEpisodeIndex = currentEpisodeIndexRef.current;
      const generation = recoveryGenerationRef.current;
      const pageGeneration = intentRef?.current.generation;
      const isCurrent = () =>
        generation === recoveryGenerationRef.current &&
        pageGeneration === intentRef?.current.generation &&
        currentEpisodeIndexRef.current === probeEpisodeIndex;
      const inflightKey = `${generation}|${probeEpisodeIndex}|${sourceKey}`;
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
      const inflight = inflightProbesRef.current.get(inflightKey);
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
            if (isCurrent())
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
            options.auto === true,
          );
          if (probeController.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }

          // A probe from a previous episode may finish after a fast seek. It
          // can still resolve its own promise, but it must never mutate the
          // new episode's evidence table or become a switch target.
          if (!isCurrent()) throw new DOMException('Aborted', 'AbortError');

          const playbackUrl =
            serverProbe.playbackUrl || serverProbe.resolvedUrl || '';
          const mediaType = (serverProbe.mediaType ||
            'unknown') as PlaybackMediaType;
          if (
            playbackUrl &&
            serverProbe.status === 'ok' &&
            serverProbe.playable !== false &&
            !serverProbe.hasError &&
            mediaType !== 'page' &&
            !isBridgeEpisodeUrl(episodeUrl)
          ) {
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
            if (isCurrent()) {
              mergeSourceProbeResult(source, result, { force, episodeUrl });
            }
            return result;
          }

          const declared = normalizeResolutionLevel(
            source.resolution_level || source.resolution || source.quality_tag,
          );
          const measured = await browserProbe;
          if (!isCurrent() || probeController.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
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
            evidenceAt: Date.now(),
            verifiedPosition: options.position ?? 0,
          };
          if (isCurrent()) {
            mergeSourceProbeResult(source, result, { force, episodeUrl });
          }
          return result;
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) {
            if (signal?.aborted) throw error;
            const result = buildSourceProbePartial(
              '预检超时，播放时继续验证',
              'timeout',
            );
            if (isCurrent()) {
              mergeSourceProbeResult(source, result, { force, episodeUrl });
            }
            return result;
          }

          const result = buildSourceProbeFailure(
            error instanceof Error ? error.message : '检测失败',
            'unknown',
          );
          if (isCurrent()) {
            mergeSourceProbeResult(source, result, { force, episodeUrl });
          }
          return result;
        } finally {
          clearTimeout(probeTimer);
          signal?.removeEventListener('abort', abortFromParent);
          if (track && isCurrent()) {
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
      inflightProbesRef.current.set(inflightKey, promise);
      const release = () => {
        if (inflightProbesRef.current.get(inflightKey) === promise) {
          inflightProbesRef.current.delete(inflightKey);
        }
      };
      promise.then(release, release);
      return promise;
    },
    [
      currentEpisodeIndexRef,
      getSourceEpisodeUrl,
      mergeSourceProbeResult,
      probePlaybackSourceOnServer,
    ],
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
      if (sources.length === 0) return;
      const queue = probeQueueRef.current;
      if (!queue) return;
      if (options.mode === 'manual') queue.cancelAll();
      const generation = queue.getGeneration();
      const total = sources.length;
      const runId = ++sourceProbeRunIdRef.current;
      let done = 0;
      queue.setWorker(async (source, signal) => {
        try {
          await probePlaybackSource(source, {
            force: options.force,
            sample: options.mode === 'manual',
            browser: options.mode === 'manual',
            auto: options.mode === 'auto',
            timeoutMs: options.timeoutMs,
            signal,
          });
        } catch (error) {
          if (!isAbortError(error) && !signal.aborted) {
            // eslint-disable-next-line no-console
            console.warn('Source probe failed:', error);
          }
        } finally {
          done += 1;
          if (sourceProbeRunIdRef.current === runId) {
            setSourceProbeProgress({
              running: true,
              mode: options.mode,
              done,
              total,
            });
          }
        }
      });
      setSourceProbeProgress({
        running: true,
        mode: options.mode,
        done: 0,
        total,
      });
      queue.enqueue(
        sources.map((source) => ({
          key: `${currentEpisodeIndexRef.current}|${getSourceProbeKey(source)}`,
          value: source,
          priority: options.mode === 'manual' ? 10 : 0,
        })),
        generation,
      );
      await queue.waitForIdle();
      if (sourceProbeRunIdRef.current === runId && !queue.aborted) {
        setSourceProbeProgress({
          running: false,
          mode: options.mode,
          done: total,
          total,
        });
      }
    },
    [currentEpisodeIndexRef, probePlaybackSource],
  );

  const handleManualSourceSpeedTest = useCallback(async () => {
    await runSourceProbeQueue(availableSources, {
      mode: 'manual',
      force: true,
      concurrency: SOURCE_PROBE_MANUAL_CONCURRENCY,
      timeoutMs: SOURCE_PROBE_MANUAL_TIMEOUT_MS,
    });
  }, [availableSources, runSourceProbeQueue]);

  const assessLine = (
    source: SearchResult,
    result: VideoSourceTestResult | undefined,
    backup = true,
    position = playerRef.current?.video?.currentTime || 0,
    reference = detailRef.current,
    index = currentEpisodeIndexRef.current,
    duration = playerRef.current?.duration,
    emergency = false,
  ) => {
    const key = getSourceProbeKey(source);
    const active = getSourceProbeKey({
      source: currentSourceRef.current,
      id: currentIdRef.current,
    });
    if (
      !result ||
      result.fromCache ||
      result.hasError ||
      isSourceCoolingDown(source.source) ||
      matchEpisode(source, index, reference) < 0 ||
      playbackFailureKeysRef.current.has(
        `${key}-${matchEpisode(source, index, reference)}`,
      ) ||
      !compatibleDuration(duration, result.durationSeconds, position) ||
      Date.now() - (result.evidenceAt || result.testedAt || 0) > 120000 ||
      !(emergency
        ? isVerifiedPlaybackResult(result)
        : isSustainableQuality(
            result,
            playerRef.current?.video?.playbackRate || 1,
          ))
    )
      return false;
    return (
      !backup ||
      (key !== active &&
        Boolean(result.mediaFingerprint) &&
        result.mediaFingerprint !==
          sourceVideoInfoMapRef.current.get(active)?.mediaFingerprint &&
        Math.abs((result.verifiedPosition ?? 0) - position) <= 15)
    );
  };
  const reliableBackupKeys = () => {
    const fingerprints = new Set<string>();
    return new Set(
      availableSourcesRef.current.flatMap((source) => {
        const key = getSourceProbeKey(source);
        const result = sourceVideoInfoMapRef.current.get(key);
        // A distinct path can rescue playback, but shares a failure domain.
        const fingerprint = result?.mediaFingerprint?.split('|')[0];
        if (
          !assessLine(source, result) ||
          !fingerprint ||
          fingerprints.has(fingerprint)
        )
          return [];
        fingerprints.add(fingerprint);
        return [key];
      }),
    );
  };
  const countReliableBackups = () => reliableBackupKeys().size;
  const sourceCounts = () => {
    const verified = availableSourcesRef.current.filter((source) =>
      isVerifiedPlaybackResult(
        sourceVideoInfoMapRef.current.get(getSourceProbeKey(source)),
      ),
    );
    const fingerprints = new Set(
      verified
        .map(
          (source) =>
            sourceVideoInfoMapRef.current
              .get(getSourceProbeKey(source))
              ?.mediaFingerprint?.split('|')[0],
        )
        .filter(Boolean),
    );
    return {
      verified: verified.length,
      independent: fingerprints.size,
      sustainable: verified.filter((source) =>
        assessLine(
          source,
          sourceVideoInfoMapRef.current.get(getSourceProbeKey(source)),
          false,
        ),
      ).length,
    };
  };
  const sustainableCurrent = () => {
    const source = detailRef.current;
    return (
      !!source &&
      assessLine(
        source,
        sourceVideoInfoMapRef.current.get(getSourceProbeKey(source)),
        false,
      )
    );
  };

  // 单一按需补源调度器：每完成一批才决定是否继续，暂停不消费 offset。
  const searchMoreSources = useCallback(
    async (
      manual = false,
      maxBatches = Number.POSITIVE_INFINITY,
      owner?: AbortSignal,
    ) => {
      // The only optional search in this mode is a user-initiated Legado
      // lookup. It must not trigger or consume the automatic CMS allowance.
      const manualOnly = isTvboxFirstClient();
      if (
        (manualOnly && (!manual || owner)) ||
        moreSourcesStateRef.current === 'searching' ||
        moreSourcesExhaustedRef.current ||
        searchedSiteCount() >= PLAYBACK_SEARCH_DEFAULTS.maxSites
      ) {
        return;
      }
      if (
        shouldPauseSourceSearch({
          manual,
          sustainableCurrent: sustainableCurrent(),
          reliableBackups: countReliableBackups(),
        })
      ) {
        setMoreSources((previous) => ({
          ...previous,
          state: 'idle',
          reason: '当前线路流畅且已有可靠备用',
          searched: searchedSiteCount(),
          budget: PLAYBACK_SEARCH_DEFAULTS.maxSites,
        }));
        moreSourcesStateRef.current = 'idle';
        return;
      }
      const query = (
        (!manualOnly && searchTitle) ||
        videoTitleRef?.current ||
        ''
      ).trim();
      if (!query) return;

      const updateMoreSources = (
        state: 'idle' | 'searching' | 'done' | 'error',
        added = 0,
      ) => {
        moreSourcesStateRef.current = state;
        setMoreSources((previous) => ({
          ...previous,
          state,
          reason:
            state === 'searching'
              ? manual
                ? '手动搜索或当前集恢复'
                : '当前线路或备用证据不足'
              : state === 'done'
                ? '站点预算或候选列表已耗尽'
                : state === 'error'
                  ? '搜索请求失败'
                  : undefined,
          added,
          searched: searchedSiteCount(),
          budget: PLAYBACK_SEARCH_DEFAULTS.maxSites,
        }));
      };
      updateMoreSources('searching');

      const controller = new AbortController();
      const abortSearch = () => controller.abort();
      if (owner?.aborted) abortSearch();
      else owner?.addEventListener('abort', abortSearch, { once: true });
      moreSourcesControllerRef.current = controller;
      const generation = moreSourcesGenerationRef.current;
      let added = 0;
      let offset = Math.max(
        moreSourcesOffsetRef.current,
        searchBudgetRef?.current.offset || 0,
      );
      let searched = offset;
      let batches = 0;
      let pausedForQuality = false;
      try {
        while (
          offset + (searchBudgetRef?.current.firstRound || 0) <
            PLAYBACK_SEARCH_DEFAULTS.maxSites &&
          !controller.signal.aborted &&
          generation === moreSourcesGenerationRef.current
        ) {
          if (
            shouldPauseSourceSearch({
              manual,
              sustainableCurrent: sustainableCurrent(),
              reliableBackups: countReliableBackups(),
            })
          ) {
            pausedForQuality = true;
            break;
          }
          const response = await untilAborted(
            fetch(
              manualOnly
                ? '/api/search/ws?q=' + encodeURIComponent(query) + '&expand=1'
                : (searchBudgetRef?.current.url(query, offset) ??
                    `/api/search/ws?q=${encodeURIComponent(query)}&expand=1&playback=1&offset=${offset}`),
              { signal: controller.signal },
            ),
            controller.signal,
          );
          if (
            controller.signal.aborted ||
            generation !== moreSourcesGenerationRef.current
          )
            return;
          if (!response?.ok || !response.body) throw new Error('搜索失败');
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let total = 0;
          while (true) {
            const chunk = await untilAborted(reader.read(), controller.signal);
            if (
              controller.signal.aborted ||
              generation !== moreSourcesGenerationRef.current
            )
              return;
            if (!chunk || chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            const events = buffer.split('\n\n');
            buffer = events.pop() || '';
            for (const event of events) {
              const line = event
                .split('\n')
                .find((part) => part.startsWith('data: '));
              if (!line) continue;
              const data = JSON.parse(line.slice(6));
              if (!manualOnly && data.type === 'start') {
                total = Math.max(
                  0,
                  Math.min(
                    data.totalSources || 0,
                    PLAYBACK_SEARCH_DEFAULTS.batchSites,
                  ),
                );
                moreSourcesOffsetRef.current = offset + total;
                searchBudgetRef?.current.record(offset, total, data.sites);
              }
              if (data.type !== 'source_result' || controller.signal.aborted)
                continue;
              const newSources = pickNewMoreSources(
                data.results || [],
                availableSourcesRef.current,
                {
                  title: videoTitleRef.current,
                  year: videoYearRef.current,
                  searchType,
                },
              );
              if (newSources.length) {
                added += newSources.length;
                availableSourcesRef.current = [
                  ...availableSourcesRef.current,
                  ...newSources,
                ];
                setAvailableSources((previous) => {
                  const keys = new Set(previous.map(getSourceProbeKey));
                  return previous.concat(
                    newSources.filter(
                      (source) => !keys.has(getSourceProbeKey(source)),
                    ),
                  );
                });
                searchListeners.current.forEach((listener) => listener());
              }
            }
          }
          const batchSites = Math.max(
            0,
            Math.min(total, PLAYBACK_SEARCH_DEFAULTS.batchSites),
          );
          searched = Math.min(
            PLAYBACK_SEARCH_DEFAULTS.maxSites,
            searched + batchSites,
          );
          moreSourcesOffsetRef.current = offset + batchSites;
          offset += batchSites;
          setMoreSources((previous) => ({
            ...previous,
            state: 'searching',
            added,
            searched: searchedSiteCount(),
            budget: PLAYBACK_SEARCH_DEFAULTS.maxSites,
            round: Math.ceil(searched / PLAYBACK_SEARCH_DEFAULTS.batchSites),
          }));
          if (
            total < PLAYBACK_SEARCH_DEFAULTS.batchSites ||
            searchedSiteCount() >= PLAYBACK_SEARCH_DEFAULTS.maxSites
          ) {
            moreSourcesExhaustedRef.current = true;
            break;
          }
          batches += 1;
          if (batches >= maxBatches) break;
        }
        if (
          !controller.signal.aborted &&
          generation === moreSourcesGenerationRef.current
        ) {
          updateMoreSources(
            moreSourcesExhaustedRef.current ? 'done' : 'idle',
            added,
          );
          if (pausedForQuality) {
            setMoreSources((previous) => ({
              ...previous,
              reason: '当前线路流畅且已有可靠备用',
            }));
          }
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          generation !== moreSourcesGenerationRef.current
        )
          return;
        // eslint-disable-next-line no-console
        console.error('搜索更多源失败:', err);
        updateMoreSources('error');
      } finally {
        owner?.removeEventListener('abort', abortSearch);
        if (moreSourcesControllerRef.current === controller) {
          moreSourcesControllerRef.current = null;
          if (
            generation === moreSourcesGenerationRef.current &&
            controller.signal.aborted
          ) {
            updateMoreSources('idle', added);
          }
          searchListeners.current.forEach((listener) => listener());
        }
      }
    },
    [
      searchTitle,
      searchBudgetRef,
      searchType,
      setAvailableSources,
      videoTitleRef,
      videoYearRef,
      currentIdRef,
      currentSourceRef,
      playerRef,
    ],
  );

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
    readNewCandidates?: () => SearchResult[],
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
    const concurrency = Math.min(3, readNewCandidates ? 3 : sources.length);
    const generation = recoveryGenerationRef.current;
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
    controller.signal.addEventListener('abort', endRound, { once: true });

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
        // Only a source explicitly chosen by the user or their history skips auto=1.
        auto: !isUserSelectedSource(
          source,
          intentRef?.current.userSelectedTarget,
        ),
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

    const appendCandidates = () => {
      const known = new Set(sources.map(getSourceProbeKey));
      for (const source of readNewCandidates?.() || []) {
        const key = getSourceProbeKey(source);
        if (known.has(key)) continue;
        sources.push(source);
        known.add(key);
      }
    };
    const runProbeWorker = async () => {
      while (!hasAcceptableResult && !roundOver && !controller.signal.aborted) {
        appendCandidates();
        if (nextSourceIndex >= sources.length) return;
        const sourceIndex = nextSourceIndex++;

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

    let activeWorkers = 0;
    const fillProbeSlots = () => {
      if (roundOver || hasAcceptableResult || controller.signal.aborted) return;
      appendCandidates();
      const slots = Math.min(
        concurrency - activeWorkers,
        sources.length - nextSourceIndex,
      );
      for (let i = 0; i < slots; i += 1) {
        activeWorkers += 1;
        void runProbeWorker().finally(() => {
          activeWorkers -= 1;
          if (activeWorkers === 0) endRound();
        });
      }
      if (activeWorkers === 0) endRound();
    };
    searchListeners.current.add(fillProbeSlots);
    fillProbeSlots();
    await roundEnded;
    searchListeners.current.delete(fillProbeSlots);
    roundOver = true;
    clearTimeout(deadlineTimer);
    clearTimeout(comparisonTimer);
    if (
      controller.signal.aborted ||
      generation !== recoveryGenerationRef.current
    ) {
      throw new DOMException('Aborted', 'AbortError');
    }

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
      comparePlaybackMetrics(a.testResult, b.testResult, a.source, b.source),
    );

    // 按实测指标选，冷却中的源排到最后；不再按失败次数重排同档源，
    // 否则同一个「从没失败过」的源会在所有视频里胜出。
    return sortSourcesWithCooldown(
      rankedResults.map((result) => result.source),
    )[0];
  };

  const probeEvidenceGeneration = useRef(-1);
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
    const isAppendOnly =
      previousScope !== '' && scopeKey.startsWith(`${previousScope}|`);
    if (previousScope !== scopeKey) {
      sourceProbeScopeRef.current = scopeKey;
      // 只是在同一集后面追加了源（搜索更多源）时保留已有测速结果，只测新源
      if (probeEvidenceGeneration.current !== recoveryGenerationRef.current) {
        probeEvidenceGeneration.current = recoveryGenerationRef.current;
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
    // Let foreground preference publish its winner first. The automatic
    // queue can then reuse its samples instead of racing the same segments.
    if (intentRef && !ownsPublishedMedia()) return;
    const sourcesToProbe = (
      isAppendOnly
        ? availableSources.filter(
            (source) =>
              !sourceVideoInfoMapRef.current.has(getSourceProbeKey(source)),
          )
        : availableSources
    ).filter(backgroundCandidate);
    void runSourceProbeQueue(sourcesToProbe, {
      mode: 'auto',
      force: false,
      concurrency: SOURCE_PROBE_AUTO_CONCURRENCY,
      timeoutMs: SOURCE_PROBE_TIMEOUT_MS,
    });
  }, [
    availableSourceSignature,
    mediaCycle,
    videoUrl,
    availableSources,
    currentEpisodeIndex,
    loading,
    runSourceProbeQueue,
    seedCachedProbeResults,
  ]);

  // The append-only path above intentionally leaves existing probes running;
  // this is the only lifetime cleanup for the queue.
  useEffect(
    () => () => {
      probeQueueRef.current?.cancelAll();
      preferProbeControllerRef.current?.abort();
      moreSourcesControllerRef.current?.abort();
    },
    [],
  );

  // 只由质量状态驱动补源；不再等待整批测速完成，也不再设置一次性自动尝试锁。
  useEffect(() => {
    if (isTvboxFirstClient() || loading || availableSources.length === 0)
      return;
    const shouldSearch = !shouldPauseSourceSearch({
      manual: false,
      sustainableCurrent: sustainableCurrent(),
      reliableBackups: countReliableBackups(),
    });
    if (shouldSearch && !recoveryRef.current) void searchMoreSources();
  }, [
    availableSources,
    currentId,
    currentSource,
    loading,
    playerRef,
    searchMoreSources,
    sourceVideoInfoMap,
  ]);

  // 换源列表里排名前 2 的源提前建立连接，切过去时少等一次握手
  useEffect(() => {
    pickTopSources(
      availableSources.filter(backgroundCandidate),
      sourceVideoInfoMap,
      2,
    ).forEach((source) => preconnectManifest(getSourceEpisodeUrl(source)));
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
  // The selected intent owns both preference and URL publication.
  useEffect(() => {
    if (loading || !detail) return;
    const generation = recoveryGenerationRef.current;
    const pageGeneration = intentRef?.current.generation;
    const sequence = ++videoUrlResolveSeqRef.current;
    const controller = new AbortController();
    const transaction = recoveryRef.current;
    const signal =
      recoveryAttemptController.current?.signal || controller.signal;
    const target = transaction?.activeTarget;
    const current = () =>
      sequence === videoUrlResolveSeqRef.current &&
      generation === recoveryGenerationRef.current &&
      pageGeneration === intentRef?.current.generation &&
      (!transaction ||
        (recoveryRef.current === transaction &&
          target === transaction.activeTarget &&
          !transaction.controller.signal.aborted &&
          !signal.aborted &&
          performance.now() < transaction.deadline));
    const commit = async () => {
      const initialPreference = intent?.preference;
      const selectionIndex =
        initialPreference?.episodeIndex ?? currentEpisodeIndex;
      const reference = initialPreference?.reference ?? detail;
      const savedTitle = initialPreference?.episodeTitle;
      const shouldPrefer =
        optimizationEnabled &&
        !transaction &&
        !isPrivateLibrarySource(detail.source) &&
        episodePreferenceKeyRef.current !== generation &&
        (intent
          ? !!initialPreference ||
            intent.kind === 'episode-change' ||
            intent.kind === 'auto-next'
          : episodePreferenceKeyRef.current !== undefined);
      episodePreferenceKeyRef.current = generation;
      const isUserSelected = (source: { source: string; id: string }) =>
        !transaction &&
        isUserSelectedSource(source, intentRef?.current.userSelectedTarget);
      const keepUserSelectedBridge =
        !transaction &&
        shouldKeepUserSelectedBridge(
          detail,
          intentRef?.current.userSelectedTarget,
        );
      const detailEligible = isUserSelected(detail) || isAutoSelectable(detail);
      const tvbox = searchBudgetRef?.current.tvbox;
      const candidatesForEpisode = () => {
        const candidates = [
          ...(detailEligible ? [detail] : []),
          ...(tvbox?.sources() ?? availableSourcesRef.current).filter(
            (source) =>
              getSourceProbeKey(source) !== getSourceProbeKey(detail) &&
              isAutoSelectable(source),
          ),
        ].filter((source) => {
          const index = matchEpisode(
            source,
            selectionIndex,
            reference,
            savedTitle,
          );
          return (
            index >= 0 &&
            (!tvbox ||
              transaction ||
              !playbackFailureKeysRef.current.has(
                getSourceProbeKey(source) + '-' + index,
              ))
          );
        });
        if (tvbox && !transaction && intent?.kind !== 'manual-source') {
          const primary = candidates.filter((source) =>
            isBridgeSourceKey(source.source),
          );
          if (primary.length) return primary;
        }
        return candidates;
      };
      let candidates = candidatesForEpisode();
      if (!candidates.length && !transaction && tvbox) {
        setIsVideoLoading(true);
        await tvbox.ensureCandidate(
          () => candidatesForEpisode().length > 0,
          controller.signal,
        );
        candidates = candidatesForEpisode();
      } else if (!candidates.length && !transaction && !isTvboxFirstClient()) {
        setIsVideoLoading(true);
        const timer = setTimeout(
          () => controller.abort(),
          PLAYBACK_SEARCH_DEFAULTS.emergencySearchBudgetMs,
        );
        const search = moreSourcesControllerRef.current
          ? undefined
          : searchMoreSources(true, Infinity, controller.signal);
        try {
          while (
            current() &&
            !controller.signal.aborted &&
            !candidates.length
          ) {
            let notify: () => void = () => undefined;
            const update = new Promise<void>((resolve) => {
              notify = resolve;
            });
            searchListeners.current.add(notify);
            try {
              await untilAborted(
                search ? Promise.race([update, search]) : update,
                controller.signal,
              );
              candidates = candidatesForEpisode();
              if (!moreSourcesControllerRef.current) break;
            } finally {
              searchListeners.current.delete(notify);
            }
          }
        } finally {
          clearTimeout(timer);
        }
      }
      if (!current()) return;
      if (!candidates.length) {
        if (transaction) recoveryTargetFailure.current?.();
        else {
          setVideoUrl('');
          setIsVideoLoading(false);
          setError('搜索结束，当前剧集没有可用播放地址');
        }
        return;
      }
      let best = candidates.includes(detail) ? detail : candidates[0];
      const keepManualBridge =
        keepUserSelectedBridge && candidates.includes(detail);
      if (shouldPrefer && !keepManualBridge && candidates.length > 1) {
        setIsVideoLoading(true);
        best = await preferBestSource(
          candidates,
          initialPreference
            ? candidates
            : [
                best,
                ...rankByHistoryAndQuality(
                  candidates.filter((candidate) => candidate !== best),
                  sourceVideoInfoMapRef.current,
                ).slice(0, 2),
              ],
          selectionIndex,
          initialPreference?.position ?? 0,
          best,
          reference,
          savedTitle,
          initialPreference?.expectedDuration,
          () =>
            candidatesForEpisode().filter(
              (candidate) =>
                !candidates.some(
                  (previous) =>
                    getSourceProbeKey(previous) ===
                    getSourceProbeKey(candidate),
                ),
            ),
        ).catch(() => best);
      }
      if (!current()) return;
      if (best !== detail) {
        const result = await latestSwitch.current(
          best.source,
          best.id,
          best.title,
          best,
          undefined,
          initialPreference?.position ?? 0,
          matchEpisode(best, selectionIndex, reference, savedTitle),
        );
        if (!current() || result === 'success') return;
      }
      const raw = detail.episodes?.[currentEpisodeIndex]?.trim();
      const autoResolve = !isUserSelected(detail);
      const resolved = raw
        ? await resolvePlaybackSource(
            raw,
            detail.source,
            signal,
            false,
            autoResolve,
          )
        : null;
      const url = resolved
        ? isBridgeEpisodeUrl(raw)
          ? resolved.playbackUrl || ''
          : resolved.playbackUrl || resolved.resolvedUrl || raw || ''
        : '';
      if (!current()) return;
      if (!url) {
        if (!transaction && isBridgeEpisodeUrl(raw)) {
          if (tvbox) {
            // URL resolution failed before the player acquired media, so the
            // normal stall watchdog cannot own this failure. Do not bounce
            // between two failed references in this episode generation.
            playbackFailureKeysRef.current.add(
              getSourceProbeKey(detail) + '-' + currentEpisodeIndex,
            );
            await tvbox.ensureCandidate(
              () => candidatesForEpisode().length > 0,
              controller.signal,
            );
            if (!current()) return;
          }
          const fallbackCandidates = candidatesForEpisode().filter(
            (candidate) => candidate !== detail,
          );
          if (fallbackCandidates.length) {
            let fallback = fallbackCandidates[0];
            if (optimizationEnabled && fallbackCandidates.length > 1) {
              fallback = await preferBestSource(
                fallbackCandidates,
                fallbackCandidates.slice(0, 3),
                selectionIndex,
                initialPreference?.position ?? 0,
                fallback,
                reference,
                savedTitle,
                initialPreference?.expectedDuration,
              ).catch(() => fallback);
            }
            if (!current()) return;
            const switched = await latestSwitch.current(
              fallback.source,
              fallback.id,
              fallback.title,
              fallback,
              undefined,
              initialPreference?.position ?? 0,
              matchEpisode(fallback, selectionIndex, reference, savedTitle),
            );
            if (!current() || switched === 'success') return;
          }
        }
        throw new Error('播放地址为空');
      }
      if (transaction && isSamePlayerMedia(url, videoUrl)) {
        recoveryTargetFailure.current?.();
        return;
      }
      setMediaCycle(++publication.current);
      publishedMedia.current = {
        generation: pageGeneration ?? generation,
        source: detail.source,
        id: detail.id,
        index: currentEpisodeIndex,
        url,
        mediaVersion: resolved?.mediaVersion,
        remainingLines: resolved?.remainingLines,
      };
      if (transaction)
        recoveryMediaRef.current = { target, url, playing: false };
      setVideoUrl((previous) => (previous === url ? previous : url));
      if (isSamePlayerMedia(url, videoUrl) && !transaction)
        setIsVideoLoading(false);
    };
    void commit().catch(() => {
      if (!current()) return;
      if (transaction) recoveryTargetFailure.current?.();
      else {
        setIsVideoLoading(false);
        setError('无法加载当前剧集播放地址');
      }
    });
    return () => {
      controller.abort();
      videoUrlResolveSeqRef.current += 1;
    };
  }, [detail, currentEpisodeIndex, loading, sessionScope, searchTitle]);

  /**
   * A refused Bridge media address (expired signature or token) is
   * re-resolved once per failure cycle, skipping the server's cached
   * address. Refresh, publish, startup, sustained decode confirmation and any
   * subsequent fallback recovery all share one absolute 18-second deadline
   * established on the first failure.
   */
  const refreshBridgeMedia = (
    reason: string,
    failure: {
      status?: number;
      mediaErrorKind?: MediaErrorKind;
      nativeCode?: number;
      url?: string;
      mediaVersion?: string;
    },
  ) => {
    if (recoveryRef.current || !ownsPublishedMedia()) return false;
    const activeSource = currentSourceRef.current;
    const activeId = currentIdRef.current;
    const episodeIndex = currentEpisodeIndexRef.current;
    const generation = recoveryGenerationRef.current;
    const pageGeneration = intentRef?.current.generation;
    const published = publishedMedia.current;
    // Ignore late errors belonging to an already-superseded media version or URL.
    if (
      failure.mediaVersion &&
      ((published?.mediaVersion &&
        failure.mediaVersion !== published.mediaVersion) ||
        supersededBridgeVersionsRef.current.has(failure.mediaVersion))
    ) {
      return true;
    }
    if (failure.url && supersededBridgeUrlsRef.current.length > 0) {
      const failedNorm = normalizeBridgeMediaUrl(failure.url);
      const currentNorm = normalizeBridgeMediaUrl(published?.url);
      const failedDir = bridgeMediaDirPrefix(failedNorm);
      const currentDir = bridgeMediaDirPrefix(currentNorm);
      const isStaleUrl = supersededBridgeUrlsRef.current.some(
        (prev) =>
          (prev.url === failedNorm && failedNorm !== currentNorm) ||
          (Boolean(prev.dir) &&
            failedDir === prev.dir &&
            prev.dir !== currentDir),
      );
      if (isStaleUrl) return true;
    }
    const existingRefresh = activeBridgeRefreshRef.current;
    if (
      existingRefresh &&
      existingRefresh.generation === generation &&
      existingRefresh.source === activeSource &&
      existingRefresh.id === activeId &&
      existingRefresh.episodeIndex === episodeIndex
    ) {
      // Absorb concurrent HLS errors while the single refresh request is in flight.
      if (existingRefresh.phase === 'resolving') return true;
      // The refreshed URL itself failed before sustained playback: stop waiting
      // on it and hand off to normal recovery with the original deadline intact.
      const originalStart = existingRefresh.startedAt;
      clearActiveBridgeRefresh(false);
      recoveryStartRef.current = originalStart;
      return false;
    }
    const rawUrl = detailRef.current?.episodes?.[episodeIndex]?.trim();
    const key = `${published?.generation}|${activeSource}|${activeId}|${episodeIndex}`;
    const now = performance.now();
    bridgeRefreshHistoryRef.current = bridgeRefreshHistoryRef.current.filter(
      (ts) => now - ts < BRIDGE_REFRESH_BURST_WINDOW_MS,
    );
    const stormBlocked =
      bridgeRefreshHistoryRef.current.length >= BRIDGE_REFRESH_BURST_MAX;
    if (
      !rawUrl ||
      stormBlocked ||
      !shouldRefreshBridgeMedia({
        rawUrl,
        ...failure,
        remainingLines: published?.remainingLines,
        alreadyRefreshed: bridgeRefreshKeysRef.current.has(key),
      })
    )
      return false;
    bridgeRefreshKeysRef.current.add(key);
    bridgeRefreshHistoryRef.current.push(now);
    const failedUrlNorm = normalizeBridgeMediaUrl(published?.url);
    const failedVersion = published?.mediaVersion;
    const startedAt = Math.min(recoveryStartRef.current ?? Infinity, now);
    const deadline =
      startedAt + PLAYBACK_SEARCH_DEFAULTS.emergencySearchBudgetMs;
    recoveryStartRef.current = startedAt;
    const remainingMs = () => Math.max(0, deadline - performance.now());

    const controller = new AbortController();
    const ownsRefresh = () =>
      activeBridgeRefreshRef.current?.controller === controller &&
      !recoveryRef.current &&
      generation === recoveryGenerationRef.current &&
      currentSourceRef.current === activeSource &&
      currentIdRef.current === activeId &&
      currentEpisodeIndexRef.current === episodeIndex &&
      (!intentRef || intentRef.current.generation === pageGeneration) &&
      (!activeBridgeRefreshRef.current?.publishedUrl ||
        publishedMedia.current?.url ===
          activeBridgeRefreshRef.current.publishedUrl);

    const failDeadline = () => {
      if (!ownsRefresh()) return;
      clearActiveBridgeRefresh(true);
      terminalRecoveryGeneration.current = generation;
      publishedMedia.current = undefined;
      playerRef.current?.hls?.stopLoad();
      playerRef.current?.pause?.();
      setVideoUrl('');
      setIsVideoLoading(false);
      setError?.(`${reason}，恢复预算已用尽，请重试或继续搜索`);
    };

    if (remainingMs() <= 0) {
      terminalRecoveryGeneration.current = generation;
      publishedMedia.current = undefined;
      recoveryStartRef.current = undefined;
      playerRef.current?.hls?.stopLoad();
      playerRef.current?.pause?.();
      setVideoUrl('');
      setIsVideoLoading(false);
      setError?.(`${reason}，恢复预算已用尽，请重试或继续搜索`);
      return true;
    }

    const deadlineTimer = setTimeout(failDeadline, remainingMs());
    const refreshState = {
      generation,
      pageGeneration,
      source: activeSource,
      id: activeId,
      episodeIndex,
      startedAt,
      deadline,
      phase: 'resolving' as 'resolving' | 'confirming',
      publishedUrl: undefined as string | undefined,
      playing: false,
      userSeek: undefined as { position: number; duration: number } | undefined,
      controller,
      deadlineTimer,
      confirmTimer: undefined as ReturnType<typeof setInterval> | undefined,
    };
    activeBridgeRefreshRef.current = refreshState;

    setVideoLoadingStage('sourceChanging');
    setIsVideoLoading(true);
    showToast(`${reason}，正在刷新 Bridge 播放地址`, 'info');
    const resolveTimeout = Math.min(BRIDGE_REFRESH_TIMEOUT_MS, remainingMs());
    const resolveTimer = setTimeout(() => controller.abort(), resolveTimeout);
    const recover = () => {
      if (!ownsRefresh()) return;
      clearActiveBridgeRefresh(false);
      recoveryStartRef.current = startedAt;
      autoSwitchToNextVerifiedSourceRef.current(reason, 'resolver');
    };
    const isAutoRefresh = !isUserSelectedSource(
      { source: activeSource, id: activeId },
      intentRef?.current.userSelectedTarget,
    );
    void resolvePlaybackSource(
      rawUrl,
      activeSource,
      controller.signal,
      true,
      isAutoRefresh,
      published?.mediaVersion,
    )
      .then((result) => {
        if (!ownsRefresh()) return;
        const url = result.playbackUrl;
        if (!url || result.error || !published || remainingMs() <= 0)
          return recover();
        const origin = getPlaybackPosition?.();
        if (origin && resetProgress)
          resetProgress(origin.position, origin.duration);
        else resumeTimeRef.current ??= playerRef.current?.currentTime ?? 0;
        if (failedVersion) {
          supersededBridgeVersionsRef.current.add(failedVersion);
          if (
            supersededBridgeVersionsRef.current.size >
            MAX_SUPERSEDED_BRIDGE_URLS
          ) {
            const oldest = supersededBridgeVersionsRef.current
              .values()
              .next().value;
            if (oldest) supersededBridgeVersionsRef.current.delete(oldest);
          }
        }
        if (failedUrlNorm) {
          supersededBridgeUrlsRef.current.push({
            url: failedUrlNorm,
            dir: bridgeMediaDirPrefix(failedUrlNorm),
          });
          if (
            supersededBridgeUrlsRef.current.length > MAX_SUPERSEDED_BRIDGE_URLS
          ) {
            supersededBridgeUrlsRef.current.shift();
          }
        }
        setMediaCycle(++publication.current);
        publishedMedia.current = {
          ...published,
          url,
          mediaVersion: result.mediaVersion,
          remainingLines: result.remainingLines,
        };
        refreshState.phase = 'confirming';
        refreshState.publishedUrl = url;
        setVideoUrl(url);

        // Confirm sustained playback on the refreshed address within the same
        // 18-second budget; obtaining a new URL alone does not end recovery.
        let anchorSeek = refreshState.userSeek;
        let anchorTime: number | undefined;
        let anchorFrames: number | undefined;
        refreshState.confirmTimer = setInterval(() => {
          if (!ownsRefresh()) return;
          if (remainingMs() <= 0) {
            failDeadline();
            return;
          }
          const userSeek = refreshState.userSeek;
          if (anchorSeek !== userSeek) {
            anchorSeek = userSeek;
            anchorTime = undefined;
            anchorFrames = undefined;
          }
          const video = playerRef.current?.video;
          if (
            !refreshState.playing ||
            !video ||
            video.paused ||
            video.seeking ||
            video.ended ||
            video.readyState < 2 ||
            !video.videoWidth ||
            !video.videoHeight ||
            resumeTimeRef.current
          ) {
            anchorTime = undefined;
            return;
          }
          const frameQuality = video.getVideoPlaybackQuality?.();
          const frames =
            frameQuality &&
            frameQuality.totalVideoFrames -
              (frameQuality.droppedVideoFrames || 0);
          if (anchorTime === undefined) {
            anchorTime = video.currentTime;
            anchorFrames = frames;
            return;
          }
          if (video.currentTime - anchorTime >= 0.35) {
            if (
              frames === undefined ||
              anchorFrames === undefined ||
              frames > anchorFrames
            ) {
              // Sustained playback confirmed: close this failure cycle so a
              // later independent expiry on the new version can refresh once.
              bridgeRefreshKeysRef.current.delete(key);
              clearActiveBridgeRefresh(true);
              setIsVideoLoading(false);
            }
          }
        }, 200);
      })
      .catch(recover)
      .finally(() => clearTimeout(resolveTimer));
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
    if (
      playbackCanPlayRef.current ||
      !ownsPublishedMedia() ||
      !hasVideoFrame(playerRef.current?.video)
    )
      return;
    markPlaybackCanStart();
    activity.visible.current();
    if (!recoveryRef.current && !activeBridgeRefreshRef.current)
      setIsVideoLoading(false);
    clearPlaybackVisualWatchdog();
  };

  const startPlaybackVisualWatchdog = () => {
    clearPlaybackVisualWatchdog();
    // 只累计真实推进的播放时间：缓冲、拖动、暂停期间没有画面不算编码问题。
    let lastPosition = Number.NaN;
    let advancedSeconds = 0;

    playbackVisualWatchdogTimerRef.current = setInterval(() => {
      const video = playerRef.current?.video as HTMLVideoElement | undefined;
      if (!ownsPublishedMedia() || !video || video.paused || video.ended)
        return;

      if (hasVideoFrame(video)) {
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
        availableSourcesRef.current.filter(backgroundCandidate),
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

  useEffect(() => {
    if (playbackStartupTimerRef.current) {
      clearTimeout(playbackStartupTimerRef.current);
      playbackStartupTimerRef.current = null;
    }

    playbackCanPlayRef.current = false;
    hlsRecoveryRef.current = { media: 0 };
    playbackFailureKeysRef.current.delete(
      `${currentSource}-${currentId}-${currentEpisodeIndex}`,
    );

    if (!videoUrl || loading || isPrivateLibrarySource(currentSource)) {
      armPlaybackStartupTimerRef.current = null;
      return;
    }

    const startupAt = performance.now();
    const startupDeadline = startupAt + PLAYBACK_STARTUP_FAILOVER_MS;
    const considerAt =
      startupAt + PLAYBACK_SEARCH_DEFAULTS.failoverConsiderAfterMs;
    const initialBytes = loadedBytesRef.current;
    let considered = false;
    let pendingBytes = 0;
    const arm = () => {
      if (playbackStartupTimerRef.current) {
        clearTimeout(playbackStartupTimerRef.current);
      }
      if (recoveryRef.current || activeBridgeRefreshRef.current) return;
      playbackStartupTimerRef.current = setTimeout(
        () => {
          if (
            !ownsPublishedMedia() ||
            playbackCanPlayRef.current ||
            recoveryRef.current ||
            activeBridgeRefreshRef.current
          )
            return;
          const video = playerRef.current?.video;
          if (hasVideoFrame(video)) {
            markPlaybackVisible();
            return;
          }
          // Background tabs can suspend frame presentation. Don't penalize
          // the source or disturb a paused, ready player awaiting a gesture.
          if (
            document.hidden ||
            (video?.paused && video.readyState >= 2 && video.videoWidth)
          ) {
            playbackStartupTimerRef.current = setTimeout(arm, 1000);
            return;
          }
          const elapsed = Math.round(performance.now() - startupAt);
          // FRAG_LOADED fires only after the entire segment arrives. A long
          // first fragment can still be downloading steadily at the deadline.
          const main = playerRef.current?.hls?.inFlightFragments?.main;
          const loaded =
            main?.state === 'FRAG_LOADING' ? main.frag?.stats.loaded || 0 : 0;
          const progressing = loaded > pendingBytes;
          pendingBytes = loaded;
          const receivedMedia =
            loadedBytesRef.current > initialBytes || loaded > 0;
          if (!considered && performance.now() < startupDeadline) {
            considered = true;
            if (receivedMedia || countReliableBackups() === 0) {
              arm();
              return;
            }
          }
          // If there is no reliable backup, let a progressing transfer finish
          // its 15 s HLS request, with one second for decode. Never reset it.
          const transferLimit = startupAt + 16000;
          if (
            progressing &&
            performance.now() < transferLimit &&
            countReliableBackups() === 0
          ) {
            playbackStartupTimerRef.current = setTimeout(
              arm,
              transferLimit - performance.now(),
            );
            return;
          }
          const reason = receivedMedia
            ? `网络过慢，起播预算已用尽（${elapsed}ms）`
            : '首片加载超时，未收到媒体数据';
          autoSwitchToNextVerifiedSourceRef.current(reason, 'timeout', true);
        },
        Math.max(
          0,
          (considered ? startupDeadline : considerAt) - performance.now(),
        ),
      );
    };
    armPlaybackStartupTimerRef.current = arm;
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
    const playbackSamples: Array<{
      at: number;
      position: number;
      rate: number;
      buffer: number;
    }> = [];
    const stallTimer = setInterval(() => {
      if (!ownsPublishedMedia()) return;
      const video = document.hidden ? undefined : playerRef.current?.video;
      const at = performance.now();
      if (
        !video ||
        video.paused ||
        video.seeking ||
        video.ended ||
        !video.videoWidth
      ) {
        playbackSamples.length = 0;
      } else {
        let buffer = 0;
        for (let i = 0; i < video.buffered.length; i += 1) {
          if (
            video.buffered.start(i) <= video.currentTime &&
            video.buffered.end(i) >= video.currentTime
          ) {
            buffer = video.buffered.end(i) - video.currentTime;
            break;
          }
        }
        const previous = playbackSamples.at(-1);
        if (
          previous &&
          (at - previous.at > 3000 ||
            previous.rate !== video.playbackRate ||
            video.currentTime < previous.position ||
            video.currentTime - previous.position > 5 * video.playbackRate)
        ) {
          playbackSamples.length = 0;
        }
        playbackSamples.push({
          at,
          position: video.currentTime,
          rate: video.playbackRate,
          buffer,
        });
        if (playbackSamples.length > 31) playbackSamples.shift();
        const first = playbackSamples[0];
        const elapsed = (at - first.at) / 1000;
        fragments.current = fragments.current.filter(
          (fragment) => at - fragment.at <= 30000,
        );
        const successful = fragments.current.filter(
          (fragment) => !fragment.failed,
        );
        if (elapsed >= 5) {
          const speeds = successful
            .map(({ bytes, ms }) => (bytes * 1000) / ms / 1024)
            .sort((a, b) => a - b);
          const bytes = successful.reduce((sum, item) => sum + item.bytes, 0);
          const ms = successful.reduce((sum, item) => sum + item.ms, 0);
          let stallCount = 0;
          let stallDurationSeconds = 0;
          let stalled = false;
          for (let i = 1; i < playbackSamples.length; i += 1) {
            const prior = playbackSamples[i - 1];
            const sample = playbackSamples[i];
            const stopped = sample.position - prior.position < 0.05;
            if (stopped && !stalled) stallCount += 1;
            if (stopped) stallDurationSeconds += (sample.at - prior.at) / 1000;
            stalled = stopped;
          }
          const quality = {
            recentThroughputKBps: ms ? (bytes * 1000) / ms / 1024 : undefined,
            lowPercentileThroughputKBps:
              speeds[Math.floor(speeds.length * 0.2)],
            fragmentFailureRate: fragments.current.length
              ? 1 - successful.length / fragments.current.length
              : undefined,
            bandwidthBps: successful.at(-1)?.bitrate || undefined,
            bufferSeconds: buffer,
            bufferGrowthSecondsPerSecond: (buffer - first.buffer) / elapsed,
            playbackProgressRate:
              (video.currentTime - first.position) /
              (elapsed * video.playbackRate),
            playbackRate: video.playbackRate,
            stallCount,
            stallDurationSeconds,
            evidenceAt: Date.now(),
            verifiedPosition: video.currentTime,
            evidenceSource: 'browser' as const,
          };
          setPlaybackQuality(quality);
          const key = getSourceProbeKey({
            source: currentSource,
            id: currentId,
          });
          const existing = sourceVideoInfoMapRef.current.get(key);
          if (!existing?.hasError) {
            const next = new Map(sourceVideoInfoMapRef.current);
            next.set(key, {
              quality: `${video.videoHeight}p`,
              loadSpeed: '--',
              pingTime: 0,
              ...existing,
              ...quality,
              speedKBps: quality.recentThroughputKBps || existing?.speedKBps,
              durationSeconds: video.duration,
              observedHeight: video.videoHeight,
              playable: true,
              status: 'ok',
              fromCache: false,
              bandwidthBps: quality.bandwidthBps || existing?.bandwidthBps,
            });
            sourceVideoInfoMapRef.current = next;
            setSourceVideoInfoMap(next);
          }
        }
      }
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
                auto: true,
                signal: checks.signal,
              })
                .then((result) => {
                  if (
                    !checks.signal.aborted &&
                    ownsPublishedMedia() &&
                    assessLine(source, result, true, video.currentTime)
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
          !recoveryRef.current &&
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
              if (!backgroundCandidate(source)) return false;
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
                    auto: true,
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
                const best = results
                  .filter(({ source, result }) =>
                    assessLine(source, result, true, currentVideo.currentTime),
                  )
                  .sort((a, b) =>
                    comparePlaybackMetrics(
                      a.result,
                      b.result,
                      a.source,
                      b.source,
                    ),
                  )[0];
                if (!best) return;
                switchTargetRef.current = {
                  sessionKey: playbackSessionKey({
                    title: videoTitleRef?.current || '',
                    year: videoYearRef?.current || '',
                    episode: currentEpisodeIndex,
                  }),
                  generation: recoveryGenerationRef.current,
                  episodeIndex: currentEpisodeIndex,
                  source: best.source.source,
                  id: best.source.id,
                  mediaFingerprint: best.result.mediaFingerprint,
                  position,
                  verifiedAt: Date.now(),
                  evidence: best.result.speedKBps ? 'throughput' : 'media',
                  durationSeconds: best.result.durationSeconds,
                };
                lastShortStallSwitchRef.current = Date.now();
                resumeTimeRef.current = currentVideo.currentTime;
                setVideoLoadingStage('sourceChanging');
                setIsVideoLoading(true);
                // 所有短卡恢复都进入同一个位置验证/切换事务，避免验证目标
                // 与最终调用 onSwitchSource 不一致。
                void autoSwitchToNextVerifiedSourceRef.current(
                  '当前源反复卡顿',
                  'fragment',
                  true,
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
    mediaCycle,
    videoUrl,
  ]);

  useEffect(() => {
    autoSwitchToNextVerifiedSourceRef.current = (
      reason: string,
      failureKind: VideoSourceFailureKind = 'fragment',
      _stalled = false,
    ) => {
      const activeSource = currentSourceRef.current;
      const activeId = currentIdRef.current;
      const episodeIndex = currentEpisodeIndexRef.current;
      if (!activeSource || !activeId || isPrivateLibrarySource(activeSource)) {
        return false;
      }
      if (terminalRecoveryGeneration.current === recoveryGenerationRef.current)
        return true;
      if (!ownsPublishedMedia()) return true;
      const existing = recoveryRef.current;
      if (existing) {
        if (
          existing.activeTarget?.source === activeSource &&
          existing.activeTarget.id === activeId &&
          recoveryMediaRef.current?.target === existing.activeTarget &&
          recoveryMediaRef.current.url === videoUrl
        ) {
          recoveryTargetFailure.current?.();
        }
        return true;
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

      const { position, duration: originalDuration } =
        getPlaybackPosition?.() ?? {
          position:
            resumeTimeRef.current ?? playerRef.current?.currentTime ?? 0,
          duration: playerRef.current?.duration,
        };
      resumeTimeRef.current = position;
      setVideoLoadingStage('sourceChanging');
      setIsVideoLoading(true);
      const generation = recoveryGenerationRef.current;
      const sessionKey = playbackSessionKey({
        title: videoTitleRef?.current || '',
        year: videoYearRef?.current || '',
        episode: episodeIndex,
      });
      const originalDetail = detailRef.current;
      const startedAt = Math.min(
        recoveryStartRef.current ?? Infinity,
        performance.now(),
      );
      recoveryStartRef.current = undefined;
      const transaction: RecoveryTransaction = {
        transactionId: ++transactionSequence.current,
        sessionId: sessionKey,
        generation,
        startedAt,
        deadline: startedAt + PLAYBACK_SEARCH_DEFAULTS.emergencySearchBudgetMs,
        controller: new AbortController(),
        originalPosition: position,
        originalDuration,
        attemptedTargets: new Set([
          getSourceProbeKey({ source: activeSource, id: activeId }),
        ]),
      };
      const { signal } = transaction.controller;
      const pageGeneration = intentRef?.current.generation;
      const ownsState = () =>
        recoveryRef.current === transaction &&
        generation === recoveryGenerationRef.current &&
        pageGeneration === intentRef?.current.generation;
      const remaining = () =>
        Math.max(0, transaction.deadline - performance.now());
      const valid = () => ownsState() && !signal.aborted && remaining() > 0;
      let lastFailure = '';
      const diagnostic = (phase: string, positionDelta = 0) => {
        if (ownsState())
          setRecoveryDiagnostic({
            transactionId: transaction.transactionId,
            phase,
            elapsedMs: Math.round(performance.now() - startedAt),
            positionDelta,
            failure: lastFailure,
          });
      };
      const finish = (failure?: string) => {
        if (!ownsState()) return;
        if (failure) {
          lastFailure ||= '未找到可持续播放的已验证目标';
          diagnostic('failed');
          terminalRecoveryGeneration.current = generation;
          publishedMedia.current = undefined;
          if (transaction.activeTarget) {
            playerRef.current?.hls?.stopLoad();
            playerRef.current?.pause?.();
            setVideoUrl('');
          }
          setError?.(failure);
        }
        closeRecovery(transaction);
        setIsVideoLoading(false);
      };
      recoveryRef.current = transaction;
      diagnostic('started');
      const initialRemaining = remaining();
      if (initialRemaining <= 0) {
        finish(`${reason}，恢复预算已用尽，请重试或继续搜索`);
        return true;
      }
      const deadlineTimer = setTimeout(
        () => finish(`${reason}，恢复预算已用尽，请重试或继续搜索`),
        initialRemaining,
      );
      signal.addEventListener('abort', () => clearTimeout(deadlineTimer), {
        once: true,
      });

      const tryTarget = async (
        candidate: SearchResult,
        candidateIndex: number,
        target: VerifiedSwitchTarget,
      ) => {
        if (!valid()) return false;
        transaction.activeTarget = target;
        lastFailure = '';
        diagnostic('switch-requested');
        const attempt = new AbortController();
        recoveryAttemptController.current = attempt;
        const abortAttempt = () => attempt.abort();
        signal.addEventListener('abort', abortAttempt, { once: true });
        let fail: () => void = () => undefined;
        const failure = new Promise<false>((resolve) => {
          fail = () => {
            attempt.abort();
            resolve(false);
          };
        });
        recoveryTargetFailure.current = fail;
        const targetBudget = Math.min(
          PLAYBACK_SEARCH_DEFAULTS.failoverConsiderAfterMs,
          remaining(),
        );
        const targetTimer = setTimeout(fail, targetBudget);
        let tick: ReturnType<typeof setInterval> | undefined;
        try {
          const switched = await untilAborted(
            Promise.race([
              latestSwitch.current(
                target.source,
                target.id,
                candidate.title,
                candidate,
                attempt.signal,
                target.position,
                candidateIndex,
              ),
              failure,
            ]),
            signal,
          );
          if (!valid()) return false;
          if (switched !== 'success') {
            lastFailure =
              switched === 'rejected'
                ? '切换请求被拒绝'
                : switched === 'failed'
                  ? '切换执行失败'
                  : '切换请求取消或超时';
            return false;
          }
          let anchorSeek = transaction.userSeek;
          let anchor: number | undefined;
          let anchorFrames: number | undefined;
          const advancing = new Promise<boolean>((resolve) => {
            tick = setInterval(() => {
              if (!valid()) return;
              const userSeek = transaction.userSeek;
              if (anchorSeek !== userSeek) {
                // A jump is not evidence of playback. Sample a fresh frame
                // and time baseline without restarting either timer.
                anchorSeek = userSeek;
                anchor = undefined;
              }
              const video = playerRef.current?.video;
              if (
                !recoveryMediaRef.current?.playing ||
                recoveryMediaRef.current.target !== target ||
                currentSourceRef.current !== target.source ||
                currentIdRef.current !== target.id ||
                !video ||
                video.paused ||
                video.seeking ||
                video.ended ||
                video.readyState < 2 ||
                !video.videoWidth ||
                !video.videoHeight ||
                resumeTimeRef.current
              ) {
                anchor = undefined;
                return;
              }
              const frameQuality = video.getVideoPlaybackQuality?.();
              const frames =
                frameQuality &&
                frameQuality.totalVideoFrames -
                  (frameQuality.droppedVideoFrames || 0);
              const intended = userSeek?.position ?? position;
              const drift = video.currentTime - intended;
              const expected = Math.min(
                Math.max(0, (video.duration || Infinity) - 5),
                mapResumePosition(
                  intended,
                  userSeek?.duration ?? originalDuration,
                  video.duration,
                ),
              );
              const offset = video.currentTime - expected;
              if (anchor === undefined) {
                if (Math.abs(offset) <= 3) {
                  anchor = video.currentTime;
                  anchorFrames = frames;
                  diagnostic('media-playing', drift);
                }
              } else if (
                video.currentTime - anchor >= 0.75 &&
                offset <= 6 &&
                (anchorFrames === undefined || (frames ?? 0) > anchorFrames)
              ) {
                diagnostic('confirmed', drift);
                resolve(true);
              }
            }, 250);
          });
          return (
            (await untilAborted(Promise.race([advancing, failure]), signal)) ===
            true
          );
        } catch {
          return false;
        } finally {
          attempt.abort();
          signal.removeEventListener('abort', abortAttempt);
          if (recoveryAttemptController.current === attempt)
            recoveryAttemptController.current = null;
          clearTimeout(targetTimer);
          clearInterval(tick);
          if (valid()) {
            recoveryTargetFailure.current = null;
            transaction.activeTarget = undefined;
          }
        }
      };

      // The target of a manual switch, if any; set when the attempt starts.
      let preferredTarget: VerifiedSwitchTarget | null = null;
      const isPreferred = (candidate: SearchResult) =>
        candidate.source === preferredTarget?.source &&
        candidate.id === preferredTarget.id;

      const validateTarget = async (
        candidate: SearchResult,
        candidateIndex: number,
      ) => {
        const userSeek = transaction.userSeek;
        const probeTimeout = Math.min(5000, remaining());
        const controller = new AbortController();
        const abortProbe = () => controller.abort();
        signal.addEventListener('abort', abortProbe, { once: true });
        const probeTimer = setTimeout(abortProbe, probeTimeout);
        let result: VideoSourceTestResult | undefined;
        try {
          result = await untilAborted(
            probePlaybackSource(candidate, {
              force: true,
              position: userSeek?.position ?? position,
              sample: true,
              track: false,
              episodeUrl: candidate.episodes[candidateIndex],
              timeoutMs: probeTimeout,
              signal: controller.signal,
              auto: !isPreferred(candidate),
            }),
            controller.signal,
          );
        } catch {
          // A timed out or failed validation leaves the original deadline intact.
        } finally {
          clearTimeout(probeTimer);
          signal.removeEventListener('abort', abortProbe);
        }
        return { candidate, candidateIndex, result, userSeek };
      };

      void (async () => {
        let searchStarted = false;
        preferredTarget = switchTargetRef.current;
        switchTargetRef.current = null;
        const reference = originalDetail;
        // Reserve the next free validation slot for incremental results.
        // Existing probes keep their original 5s timeout and are never penalized.
        const initialKeys = new Set(
          availableSourcesRef.current.map(getSourceProbeKey),
        );
        const tvbox = searchBudgetRef?.current.tvbox;
        const priority = (candidate: SearchResult) =>
          isPreferred(candidate)
            ? 6
            : (tvbox && isBridgeSourceKey(candidate.source)
                ? candidate.bridge_supplement
                  ? 2
                  : 4
                : 0) + Number(!initialKeys.has(getSourceProbeKey(candidate)));
        const pending = new Map<string, ReturnType<typeof validateTarget>>();
        while (valid()) {
          // A manually chosen target is the only Bridge source allowed
          // without the owner's automatic-recovery permission.
          const candidates = [
            ...getBackups(),
            ...(tvbox?.sources() ?? availableSourcesRef.current),
          ]
            .filter(
              (candidate) =>
                isPreferred(candidate) || isAutoSelectable(candidate),
            )
            .sort((a, b) => priority(b) - priority(a));
          for (const candidate of candidates) {
            if (!valid() || pending.size >= 2) break;
            const key = getSourceProbeKey(candidate);
            if (
              transaction.attemptedTargets.has(key) ||
              isSourceCoolingDown(candidate.source)
            )
              continue;
            const candidateIndex = matchEpisode(
              candidate,
              episodeIndex,
              reference,
            );
            if (candidateIndex < 0) continue;
            if (
              tvbox &&
              !isBridgeSourceKey(candidate.source) &&
              !isPreferred(candidate) &&
              (tvbox.waitingForPrimary ||
                candidates.some(
                  (item) =>
                    isBridgeSourceKey(item.source) &&
                    pending.has(getSourceProbeKey(item)),
                ))
            )
              break;
            transaction.attemptedTargets.add(key);
            diagnostic('validating');
            pending.set(key, validateTarget(candidate, candidateIndex));
          }
          let wake: () => void = () => undefined;
          const update = new Promise<undefined>((resolve) => {
            wake = () => resolve(undefined);
          });
          searchListeners.current.add(wake);
          let completed: Awaited<ReturnType<typeof validateTarget>> | undefined;
          try {
            if (tvbox && !pending.size) {
              // Let all currently viable TVBox backups finish validation before
              // spending the single CMS batch. A late primary result also wakes us.
              if (!tvbox.pending) {
                if (!tvbox.requestStandbys()) break;
                diagnostic('searching');
              }
              await tvbox.waitForUpdate(signal);
              continue;
            }
            if (
              !isTvboxFirstClient() &&
              !moreSourcesExhaustedRef.current &&
              !searchStarted &&
              !moreSourcesControllerRef.current
            ) {
              searchStarted = true;
              diagnostic('searching');
              void searchMoreSources(true, Infinity, signal).finally(wake);
            }
            if (!pending.size && !moreSourcesControllerRef.current) break;
            completed = await untilAborted(
              Promise.race([...pending.values(), update]),
              signal,
            );
          } finally {
            searchListeners.current.delete(wake);
          }
          if (!completed) continue;
          const { candidate, candidateIndex, result } = completed;
          pending.delete(getSourceProbeKey(candidate));
          if (!valid()) {
            if (ownsState() && remaining() <= 0)
              finish(`${reason}，恢复预算已用尽，请重试或继续搜索`);
            return;
          }
          // A parallel candidate may have sampled the old position while
          // the current target was starting. Reuse its slot for a fresh check.
          const userSeek = transaction.userSeek;
          if (completed.userSeek !== userSeek) {
            pending.set(
              getSourceProbeKey(candidate),
              validateTarget(candidate, candidateIndex),
            );
            continue;
          }
          const intended = userSeek?.position ?? position;
          if (
            !result ||
            !assessLine(
              candidate,
              result,
              true,
              intended,
              reference,
              episodeIndex,
              userSeek?.duration ?? originalDuration,
              true,
            ) ||
            sourceVideoInfoMapRef.current.get(
              getSourceProbeKey({ source: activeSource, id: activeId }),
            )?.mediaFingerprint === result.mediaFingerprint
          ) {
            lastFailure = '当前位置验证未通过';
            diagnostic('validation-failed');
            continue;
          }
          diagnostic('verified');
          const confirmed = await tryTarget(candidate, candidateIndex, {
            sessionKey,
            generation,
            episodeIndex,
            source: candidate.source,
            id: candidate.id,
            mediaFingerprint: result.mediaFingerprint,
            position: intended,
            verifiedAt: Date.now(),
            evidence: result.speedKBps ? 'throughput' : 'media',
            durationSeconds: result.durationSeconds,
          });
          if (!valid()) {
            if (ownsState() && remaining() <= 0)
              finish(`${reason}，恢复预算已用尽，请重试或继续搜索`);
            return;
          }
          if (confirmed) {
            showToast(`已恢复播放：${candidate.source_name}`, 'info');
            finish();
            return;
          }
          playerRef.current?.hls?.stopLoad();
          lastFailure ||= '目标起播或进度确认失败';
          diagnostic('target-failed');
          playbackFailureKeysRef.current.add(
            `${getSourceProbeKey(candidate)}-${candidateIndex}`,
          );
        }
        if (valid()) finish(`${reason}，没有可恢复的播放线路`);
        else if (ownsState() && remaining() <= 0)
          finish(`${reason}，恢复预算已用尽，请重试或继续搜索`);
      })().catch(() => finish(`${reason}，恢复失败`));
      return true;
    };
  });

  return {
    addPlaybackBytes,
    recoveryDiagnostic,
    recoveryRef,
    markRecoveryPlaying,
    ownsPublishedMedia,
    publishPrivateAudio,
    mediaCycle,
    ownsMediaCycle: () =>
      mediaCycle === publication.current && ownsPublishedMedia(),
    sourceCounts,
    countReliableBackups,
    recordPlaybackFragment,
    playbackQuality,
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
    refreshBridgeMedia,
    notifyBridgeRefreshUserSeek,
    clearPlaybackVisualWatchdog,
    markPlaybackCanStart,
    markPlaybackVisible,
    startPlaybackVisualWatchdog,
    cleanupPlayer,
  };
}
