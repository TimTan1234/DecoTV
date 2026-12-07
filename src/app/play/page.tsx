/* eslint-disable @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps, no-console */

'use client';

// NOTE: 这些重型库通过页面级代码分割自动懒加载（play 页面独立 chunk）
import Hls from 'hls.js';
import { Bell, Download, Heart, LoaderCircle } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  type ComponentRef,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { createBangumiSubscriptionId } from '@/lib/bangumi-subscription';
import {
  deleteFavorite,
  deletePlayRecord,
  deleteSkipConfig,
  generateStorageKey,
  getAllPlayRecords,
  getSkipConfig,
  isFavorited,
  saveFavorite,
  savePlayRecord,
  saveSkipConfig,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import { normalizeDownloadSource } from '@/lib/download-url';
import { findUnsupportedHlsVideoCodec } from '@/lib/player/hls-config';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { selectImmediatePlaybackUrl } from '@/lib/player/playback-source';
import {
  comparePlaybackMetrics,
  hasMeasuredMediaThroughput,
  isPlayableFallbackResult,
  isVerifiedPlaybackResult,
} from '@/lib/player/source-ranking';
import { SearchResult } from '@/lib/types';
import { generateCacheKey, globalCache } from '@/lib/unified-cache';
import {
  type PlaybackMediaType,
  type VideoSourceFailureKind,
  type VideoSourceTestResult,
} from '@/lib/utils';
import { isIOSPlatform, useCast } from '@/hooks/useCast';
import { useDanmu } from '@/hooks/useDanmu';
import { type DoubanCelebrity, useDoubanInfo } from '@/hooks/useDoubanInfo';

import type {
  DanmuManualMatchModalProps,
  DanmuManualSelection,
} from '@/components/DanmuManualMatchModal';
import EpisodeSelector from '@/components/EpisodeSelector';
import ExternalImage from '@/components/ExternalImage';
import { MovieMetaInfo } from '@/components/MovieMetaInfo';
import { MovieRecommends } from '@/components/MovieRecommends';
import { MovieReviews } from '@/components/MovieReviews';
import PageLayout from '@/components/PageLayout';
import DecoPlayer from '@/components/player/DecoPlayer';
import type {
  DecoPlayerHandle,
  PlayerCast,
  PlayerSettingItem,
} from '@/components/player/types';
import type { SkipConfigPanelProps } from '@/components/SkipConfigPanel';
import Toast from '@/components/Toast';

import { useBangumiSubscription } from '@/contexts/BangumiSubscriptionContext';
import { useDownloadManager } from '@/contexts/DownloadManagerContext';

const DanmuManualMatchModal = dynamic<DanmuManualMatchModalProps>(
  () =>
    import('../../components/DanmuManualMatchModal').then((mod) => mod.default),
  { ssr: false },
);
const SkipConfigPanel = dynamic<SkipConfigPanelProps>(
  () => import('../../components/SkipConfigPanel').then((mod) => mod.default),
  { ssr: false },
);

// 扩展 HTMLVideoElement 类型以支持 hls 属性
declare global {
  interface HTMLVideoElement {
    hls?: any;
  }
}

// Wake Lock API 类型声明
interface WakeLockSentinel {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
  removeEventListener(type: 'release', listener: () => void): void;
}

const PLAYER_PLAYBACK_RATE_KEY = 'decotv_player_playback_rate';
const PLAYER_VOLUME_KEY = 'decotv_player_volume';
const PREFERRED_AUDIO_LANG_KEY = 'preferred_audio_lang';

interface AudioTrack {
  id: number;
  name: string;
  lang?: string;
  isDefault: boolean;
  hlsIndex?: number;
}

interface HlsAudioTrackEntry {
  id?: number;
  name?: string;
  lang?: string;
  default?: boolean;
}

interface HlsAudioTrackSwitchPayload {
  id?: number;
}

interface PlaybackResolveResponse {
  playbackUrl?: string;
  resolvedUrl?: string;
  originalUrl?: string;
  mediaType?: 'hls' | 'file' | 'page' | 'unknown';
  resolved?: boolean;
  proxied?: boolean;
  error?: string;
}

interface PlaybackProbeResponse extends VideoSourceTestResult {
  playbackUrl?: string;
  originalUrl?: string;
  resolved?: boolean;
  proxied?: boolean;
  error?: string;
}

type SourceProbeMode = 'idle' | 'auto' | 'manual';

interface SourceProbeProgress {
  running: boolean;
  mode: SourceProbeMode;
  done: number;
  total: number;
}

const SOURCE_PROBE_AUTO_CONCURRENCY = 3;
const SOURCE_PROBE_MANUAL_CONCURRENCY = 2;
const SOURCE_PROBE_TIMEOUT_MS = 5000;
const SOURCE_PROBE_MANUAL_TIMEOUT_MS = 10000;
const INITIAL_PREFER_PROBE_TIMEOUT_MS = 4000;
const INITIAL_PREFER_MAX_WAIT_MS = 4500;
const PLAYBACK_STARTUP_FAILOVER_MS = 12000;
const PLAYBACK_VISUAL_WATCHDOG_DELAY_MS = 6500;
const PLAYBACK_VISUAL_WATCHDOG_INTERVAL_MS = 1500;

function getSourceProbeKey(source: Pick<SearchResult, 'source' | 'id'>) {
  return `${source.source}-${source.id}`;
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
  if (/resolver|resolve/i.test(raw)) return '播放地址解析失败';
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

function normalizeAudioLang(rawLang?: string): string {
  if (!rawLang) {
    return '';
  }

  return rawLang.trim().toLowerCase();
}

function mapAudioLanguageLabel(rawLang?: string): string {
  const lang = normalizeAudioLang(rawLang);
  if (!lang) {
    return '';
  }

  if (lang === 'zh-cn' || lang === 'cmn' || lang === 'zh-hans') {
    return '普通话';
  }

  if (
    lang === 'zh-tw' ||
    lang === 'zh-hk' ||
    lang === 'yue' ||
    lang === 'zh-hant'
  ) {
    return '粤语/繁中';
  }

  if (lang === 'zh' || lang === 'chi' || lang === 'zho') {
    return '中文';
  }

  if (lang === 'en' || lang === 'eng') {
    return 'English';
  }

  if (lang === 'ja' || lang === 'jpn') {
    return '日语';
  }

  if (lang === 'ko' || lang === 'kor') {
    return '韩语';
  }

  return rawLang || lang;
}

function isUsefulTrackName(rawName?: string): boolean {
  if (!rawName) {
    return false;
  }

  const normalized = rawName.trim();
  if (!normalized) {
    return false;
  }

  if (/^\d+$/.test(normalized)) {
    return false;
  }

  if (/^audio\s*\d+$/i.test(normalized)) {
    return false;
  }

  return true;
}

function resolveAudioTrackName(
  rawName: string | undefined,
  rawLang: string | undefined,
  index: number,
): string {
  if (isUsefulTrackName(rawName)) {
    return (rawName || '').trim();
  }

  const mappedLanguage = mapAudioLanguageLabel(rawLang);
  if (mappedLanguage) {
    return mappedLanguage;
  }

  return `音轨 ${index + 1}`;
}

function loadPreferredAudioLang(): string {
  if (typeof window === 'undefined') {
    return '';
  }

  try {
    return normalizeAudioLang(
      localStorage.getItem(PREFERRED_AUDIO_LANG_KEY) || '',
    );
  } catch {
    return '';
  }
}

function savePreferredAudioLang(rawLang?: string) {
  if (typeof window === 'undefined') {
    return;
  }

  const normalized = normalizeAudioLang(rawLang);
  if (!normalized) {
    return;
  }

  try {
    localStorage.setItem(PREFERRED_AUDIO_LANG_KEY, normalized);
  } catch {
    // ignore storage failures
  }
}

function appendAudioStreamIndex(url: string, audioStreamIndex: number): string {
  if (!url) {
    return url;
  }

  try {
    const base =
      typeof window !== 'undefined'
        ? window.location.origin
        : 'http://localhost';
    const parsed = new URL(url, base);
    parsed.searchParams.set('audioStreamIndex', String(audioStreamIndex));

    if (/^https?:\/\//i.test(url)) {
      return parsed.toString();
    }

    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}audioStreamIndex=${encodeURIComponent(String(audioStreamIndex))}`;
  }
}

function parseAudioStreamIndexFromUrl(url: string): number {
  if (!url) {
    return -1;
  }

  try {
    const base =
      typeof window !== 'undefined'
        ? window.location.origin
        : 'http://localhost';
    const parsed = new URL(url, base);
    const rawValue = parsed.searchParams.get('audioStreamIndex');
    if (!rawValue || !/^\d+$/.test(rawValue)) {
      return -1;
    }
    return Number(rawValue);
  } catch {
    return -1;
  }
}

function sanitizePlaybackRate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 1.0;
  }

  // 与播放器可选倍速保持一致，避免写入异常值
  const allowedRates = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
  return allowedRates.includes(value) ? value : 1.0;
}

function loadVolume(): number {
  if (typeof window === 'undefined') {
    return 0.7;
  }

  try {
    const value = Number(localStorage.getItem(PLAYER_VOLUME_KEY));
    return localStorage.getItem(PLAYER_VOLUME_KEY) !== null &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1
      ? value
      : 0.7;
  } catch {
    return 0.7;
  }
}

function loadPlaybackRate(): number {
  if (typeof window === 'undefined') {
    return 1.0;
  }

  try {
    const raw = localStorage.getItem(PLAYER_PLAYBACK_RATE_KEY);
    if (!raw) {
      return 1.0;
    }
    return sanitizePlaybackRate(Number(raw));
  } catch {
    return 1.0;
  }
}

function normalizeYearForMatch(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized === 'unknown' ||
    normalized === '0' ||
    normalized === 'null' ||
    normalized === 'undefined'
  ) {
    return '';
  }

  const matchedYear = normalized.match(/\d{4}/)?.[0];
  return matchedYear || '';
}

function matchesRequestedYear(
  resultYear: string,
  requestedYear: string,
): boolean {
  const normalizedRequestedYear = normalizeYearForMatch(requestedYear);
  if (!normalizedRequestedYear) {
    return true;
  }

  return normalizeYearForMatch(resultYear) === normalizedRequestedYear;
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

function PlayPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { enqueueDownload, openManager } = useDownloadManager();
  const {
    subscriptions: bangumiSubscriptions,
    isSubscribed,
    subscribeFromDetail,
    unsubscribe,
    openManager: openBangumiManager,
  } = useBangumiSubscription();

  // -----------------------------------------------------------------------------
  // 状态变量（State）
  // -----------------------------------------------------------------------------
  const [loading, setLoading] = useState(true);
  const [loadingStage, setLoadingStage] = useState<
    'searching' | 'preferring' | 'fetching' | 'ready'
  >('searching');
  const [loadingMessage, setLoadingMessage] = useState('正在搜索播放源...');
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<SearchResult | null>(null);

  // 收藏状态
  const [favorited, setFavorited] = useState(false);
  const [bangumiSubscribed, setBangumiSubscribed] = useState(false);

  // 跳过片头片尾配置
  const [skipConfig, setSkipConfig] = useState<{
    enable: boolean;
    intro_time: number;
    outro_time: number;
    preset_id?: string;
    preset_name?: string;
    preset_category?:
      | '通用'
      | '动漫'
      | '欧美剧'
      | '日剧'
      | '韩剧'
      | '综艺'
      | '纪录片';
    preset_pinned?: boolean;
  }>({
    enable: false,
    intro_time: 0,
    outro_time: 0,
    preset_id: undefined,
    preset_name: undefined,
    preset_category: undefined,
    preset_pinned: undefined,
  });
  const skipConfigRef = useRef(skipConfig);
  useEffect(() => {
    skipConfigRef.current = skipConfig;
  }, [
    skipConfig,
    skipConfig.enable,
    skipConfig.intro_time,
    skipConfig.outro_time,
  ]);

  // 跳过检查的时间间隔控制
  const lastSkipCheckRef = useRef(0);

  // 去广告开关（从 localStorage 继承，默认 true）
  const [blockAdEnabled, setBlockAdEnabled] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const v = localStorage.getItem('enable_blockad');
      if (v !== null) return v === 'true';
    }
    return true;
  });
  const blockAdEnabledRef = useRef(blockAdEnabled);
  useEffect(() => {
    blockAdEnabledRef.current = blockAdEnabled;
  }, [blockAdEnabled]);

  // 视频基本信息
  const [videoTitle, setVideoTitle] = useState(searchParams.get('title') || '');
  const [videoYear, setVideoYear] = useState(searchParams.get('year') || '');
  const [videoCover, setVideoCover] = useState('');
  const [videoDoubanId, setVideoDoubanId] = useState(0);
  const [videoTmdbId, setVideoTmdbId] = useState(0);
  // 当前源和ID
  const [currentSource, setCurrentSource] = useState(
    searchParams.get('source') || '',
  );
  const [currentId, setCurrentId] = useState(searchParams.get('id') || '');
  const initialPrivateConnectorId = searchParams.get('connectorId') || '';
  const initialPrivateSourceItemId = searchParams.get('sourceItemId') || '';

  // 搜索所需信息
  const [searchTitle] = useState(searchParams.get('stitle') || '');
  const [searchType] = useState(searchParams.get('stype') || '');

  // 是否需要优选
  const [needPrefer, setNeedPrefer] = useState(
    searchParams.get('prefer') === 'true',
  );
  const needPreferRef = useRef(needPrefer);
  useEffect(() => {
    needPreferRef.current = needPrefer;
  }, [needPrefer]);
  // 集数相关
  const [currentEpisodeIndex, setCurrentEpisodeIndex] = useState(0);

  const currentSourceRef = useRef(currentSource);
  const currentIdRef = useRef(currentId);
  const videoTitleRef = useRef(videoTitle);
  const videoYearRef = useRef(videoYear);
  const detailRef = useRef<SearchResult | null>(detail);
  const currentEpisodeIndexRef = useRef(currentEpisodeIndex);
  const privateProgressSyncRef = useRef<number>(0);

  // 同步最新值到 refs
  useEffect(() => {
    currentSourceRef.current = currentSource;
    currentIdRef.current = currentId;
    detailRef.current = detail;
    currentEpisodeIndexRef.current = currentEpisodeIndex;
    videoTitleRef.current = videoTitle;
    videoYearRef.current = videoYear;
  }, [
    currentSource,
    currentId,
    detail,
    currentEpisodeIndex,
    videoTitle,
    videoYear,
  ]);

  // 视频播放地址
  const [videoUrl, setVideoUrl] = useState('');

  // 总集数
  const totalEpisodes = detail?.episodes?.length || 0;

  // 用于记录是否需要在播放器 ready 后跳转到指定进度
  const resumeTimeRef = useRef<number | null>(null);
  // 上次使用的音量，默认 0.7
  const lastVolumeRef = useRef<number>(0.7);
  // 上次使用的播放速率，默认 1.0
  const lastPlaybackRateRef = useRef<number>(1.0);

  useEffect(() => {
    lastPlaybackRateRef.current = loadPlaybackRate();
    lastVolumeRef.current = loadVolume();
  }, []);

  // 换源相关状态
  const [availableSources, setAvailableSources] = useState<SearchResult[]>([]);
  const [sourceSearchLoading, setSourceSearchLoading] = useState(false);
  const [sourceSearchError, setSourceSearchError] = useState<string | null>(
    null,
  );

  // 优选和测速开关
  const [optimizationEnabled] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('enableOptimization');
      if (saved !== null) {
        try {
          return JSON.parse(saved);
        } catch {
          /* ignore */
        }
      }
    }
    return true;
  });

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
  const sourceProbeRunIdRef = useRef(0);
  const playbackFailureKeysRef = useRef<Set<string>>(new Set());
  const playbackCanPlayRef = useRef(false);
  const hlsRecoveryRef = useRef({ network: 0, media: 0 });
  const playbackStartupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const playbackVisualWatchdogTimerRef = useRef<ReturnType<
    typeof setInterval
  > | null>(null);
  const playbackVisualWatchdogStartedAtRef = useRef(0);
  const directPlaybackRetryKeysRef = useRef<Set<string>>(new Set());
  const autoSwitchToNextVerifiedSourceRef = useRef<
    (reason: string, failureKind?: VideoSourceFailureKind) => boolean
  >(() => false);
  const playbackUrlCacheRef = useRef<Map<string, string>>(new Map());
  const videoUrlResolveSeqRef = useRef(0);

  // 折叠状态（仅在 lg 及以上屏幕有效）
  const [isEpisodeSelectorCollapsed, setIsEpisodeSelectorCollapsed] =
    useState(false);

  // 跳过片头片尾设置面板状态
  const [isSkipConfigPanelOpen, setIsSkipConfigPanelOpen] = useState(false);

  // 弹幕刷新状态
  const isDanmuReloadingRef = useRef(false);
  const [isDanmuReloading, setIsDanmuReloading] = useState(false);

  // Toast 通知状态
  const [toast, setToast] = useState<{
    show: boolean;
    message: string;
    type: 'success' | 'error' | 'info';
  }>({
    show: false,
    message: '',
    type: 'info',
  });
  const [audioTracks, setAudioTracks] = useState<AudioTrack[]>([]);
  const [currentAudioTrack, setCurrentAudioTrack] = useState(-1);
  const [isAudioTrackSwitching, setIsAudioTrackSwitching] = useState(false);

  const audioTracksRef = useRef<AudioTrack[]>([]);
  const currentAudioTrackRef = useRef(-1);
  const privateProgressPausedRef = useRef(false);
  const pendingPrivateAudioSwitchRef = useRef(false);
  const preferredAudioScopeRef = useRef('');

  useEffect(() => {
    audioTracksRef.current = audioTracks;
    currentAudioTrackRef.current = currentAudioTrack;
  }, [audioTracks, currentAudioTrack]);

  // 显示 Toast 通知
  const showToast = (
    message: string,
    type: 'success' | 'error' | 'info' = 'info',
  ) => {
    setToast({ show: true, message, type });
  };

  useEffect(() => {
    sourceVideoInfoMapRef.current = sourceVideoInfoMap;
  }, [sourceVideoInfoMap]);

  const isPrivateLibrarySource = (source: string) =>
    source === 'private_library';

  const getPlayRecordStorageSource = (source: string, _id: string) => {
    if (!isPrivateLibrarySource(source)) {
      return source;
    }

    return 'private_library';
  };

  const getPrivatePlaybackIdentity = () => {
    const detailValue = detailRef.current;
    const activeEpisodeUrl =
      detailValue?.episodes?.[currentEpisodeIndexRef.current] || videoUrl;
    let activeEpisodeSourceItemId = '';

    if (typeof window !== 'undefined' && activeEpisodeUrl) {
      try {
        activeEpisodeSourceItemId =
          new URL(activeEpisodeUrl, window.location.origin).searchParams.get(
            'sourceItemId',
          ) || '';
      } catch {
        activeEpisodeSourceItemId = '';
      }
    }

    const connectorId =
      detailValue?.connector_id ||
      initialPrivateConnectorId ||
      currentIdRef.current.split(':')[0];
    const sourceItemId =
      activeEpisodeSourceItemId ||
      detailValue?.source_item_id ||
      initialPrivateSourceItemId;

    return {
      connectorId,
      sourceItemId,
    };
  };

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
    [],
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
    ): Promise<PlaybackProbeResponse> => {
      const params = new URLSearchParams();
      params.set('url', rawUrl);
      params.set('timeoutMs', String(timeoutMs));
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

  const isPrivateEmbyLikeSource =
    isPrivateLibrarySource(currentSource) &&
    (detail?.connector_type === 'emby' ||
      detail?.connector_type === 'jellyfin');

  const resetAudioTrackState = useCallback(() => {
    setAudioTracks([]);
    setCurrentAudioTrack(-1);
    setIsAudioTrackSwitching(false);
  }, []);

  const resolveActiveHlsTrackIndex = useCallback(
    (
      hls: Hls,
      tracks: AudioTrack[],
      payload?: HlsAudioTrackSwitchPayload,
    ): number => {
      if (typeof hls.audioTrack === 'number' && hls.audioTrack >= 0) {
        return hls.audioTrack;
      }

      const switchedId =
        typeof payload?.id === 'number' && payload.id >= 0 ? payload.id : -1;
      if (switchedId >= 0) {
        const matchedTrack = tracks.find(
          (track) => track.id === switchedId || track.hlsIndex === switchedId,
        );
        if (typeof matchedTrack?.hlsIndex === 'number') {
          return matchedTrack.hlsIndex;
        }

        return switchedId;
      }

      return -1;
    },
    [],
  );

  // 换源加载状态
  const [isVideoLoading, setIsVideoLoading] = useState(true);
  const [videoLoadingStage, setVideoLoadingStage] = useState<
    'initing' | 'sourceChanging'
  >('initing');

  // 播放进度保存相关
  const saveIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const lastSaveTimeRef = useRef<number>(0);

  const playerRef = useRef<DecoPlayerHandle | null>(null);

  // Wake Lock 相关
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);

  const [isDanmuManualModalOpen, setIsDanmuManualModalOpen] = useState(false);
  const [manualDanmuOverrides, setManualDanmuOverrides] = useState<
    Record<string, DanmuManualSelection>
  >({});
  const danmuScopeKey = `${videoTmdbId || videoDoubanId || videoTitle}_${videoYear || ''}_${currentEpisodeIndex + 1}`;
  const activeManualDanmuOverride = manualDanmuOverrides[danmuScopeKey] || null;

  // 弹幕 Hook
  const {
    danmuList,
    loading: danmuLoading,
    error: danmuError,
    matchInfo,
    loadMeta,
    reload: reloadDanmu,
  } = useDanmu({
    doubanId: videoDoubanId || undefined,
    tmdbId: videoTmdbId || undefined,
    title: videoTitle,
    year: videoYear,
    episode: currentEpisodeIndex + 1,
    manualOverride: activeManualDanmuOverride,
  });
  const danmuCount = danmuList.length;
  const isDanmuBusy = isDanmuReloading || danmuLoading;
  const isDanmuError = !danmuLoading && !!danmuError;
  const isDanmuEmpty = !danmuLoading && !danmuError && danmuCount === 0;
  const isDanmuManualOverridden = !!activeManualDanmuOverride;
  const shownEmptyDanmuHintRef = useRef('');
  const [showDanmuMeta, setShowDanmuMeta] = useState(false);
  const danmuMetaWrapRef = useRef<HTMLDivElement | null>(null);
  const danmuMetaToggleRef = useRef<HTMLButtonElement | null>(null);
  const autoRetryDanmuScopeRef = useRef('');
  const danmuSourceLabel = matchInfo
    ? `${matchInfo.animeTitle} · ${matchInfo.episodeTitle}`
    : activeManualDanmuOverride
      ? `${activeManualDanmuOverride.animeTitle || '手动匹配'} · ${
          activeManualDanmuOverride.episodeTitle ||
          `episodeId:${activeManualDanmuOverride.episodeId}`
        }`
      : '未匹配到来源';
  const danmuMatchLevelLabel = (() => {
    if (!matchInfo?.matchLevel) return null;
    const level = matchInfo.matchLevel.toLowerCase();
    if (level.includes('manual')) {
      return '手动覆盖';
    }
    if (level.includes('tmdb-id')) {
      return 'TMDB 精确匹配';
    }
    if (level.includes('exact') || level.includes('perfect')) {
      return '精确匹配';
    }
    if (
      level.includes('fuzzy') ||
      level.includes('fallback') ||
      level.includes('variant') ||
      level.includes('partial')
    ) {
      return '模糊匹配';
    }
    return matchInfo.matchLevel;
  })();
  const danmuLoadedAtText = loadMeta.loadedAt
    ? new Date(loadMeta.loadedAt).toLocaleString('zh-CN', { hour12: false })
    : '尚未加载';
  const danmuLoadSourceText = (() => {
    switch (loadMeta.source) {
      case 'cache':
        return '会话缓存';
      case 'network':
        return '网络请求';
      case 'network-retry':
        return '网络重试';
      case 'empty':
        return '空结果';
      case 'error':
        return '请求失败';
      default:
        return '初始化';
    }
  })();
  const danmuMatchModeText = isDanmuManualOverridden ? '手动覆盖' : '自动匹配';

  // 投屏 Hook
  const {
    isAvailable: castAvailable,
    isConnected: castConnected,
    deviceName: castDeviceName,
    requestSession: castRequestSession,
    loadMedia: castLoadMedia,
    endSession: castEndSession,
  } = useCast();

  // 投屏状态 refs（用于在 ArtPlayer 配置中访问最新值）
  const castAvailableRef = useRef(castAvailable);
  const castConnectedRef = useRef(castConnected);
  const castDeviceNameRef = useRef(castDeviceName);
  useEffect(() => {
    castAvailableRef.current = castAvailable;
    castConnectedRef.current = castConnected;
    castDeviceNameRef.current = castDeviceName;
  }, [castAvailable, castConnected, castDeviceName]);

  // 投屏处理函数
  const handleCastClick = async () => {
    // 检测浏览器是否支持 Cast
    if (!castAvailableRef.current) {
      // 检测是否为 iOS 设备
      if (isIOSPlatform()) {
        // iOS 设备上的所有浏览器都使用 WebKit 引擎，无法支持投屏
        playerRef.current?.notice('📱 iOS 设备不支持 Chromecast 投屏');
        showToast(
          'iOS 设备不支持 Chromecast 投屏，请使用电脑端 Chrome/Edge 浏览器',
          'info',
        );
        return;
      }

      // 检测是否为 Chromium 浏览器
      const isChrome =
        typeof window !== 'undefined' &&
        typeof window.chrome !== 'undefined' &&
        window.chrome !== null;

      if (!isChrome) {
        // 非 Chromium 浏览器
        playerRef.current?.notice('📱 请使用 Chrome 或 Edge 浏览器投屏');
        showToast('投屏功能仅支持电脑端 Chrome/Edge 浏览器', 'info');
      } else {
        // Chromium 浏览器但未检测到设备
        playerRef.current?.notice('📺 未发现可用的投屏设备');
        showToast('请确保 Chromecast 设备在同一网络', 'info');
      }
      return;
    }

    if (castConnectedRef.current) {
      // 已连接，断开投屏
      castEndSession();
      playerRef.current?.notice('✅ 已断开投屏');
      showToast('已断开投屏', 'success');
    } else {
      // 未连接，请求投屏
      try {
        await castRequestSession();
        // 连接成功后加载当前视频
        if (videoUrl && castConnectedRef.current) {
          await castLoadMedia(videoUrl, videoTitle, videoCover);
          // 暂停本地播放器
          playerRef.current?.pause();
          playerRef.current?.notice(
            `📺 正在投屏到 ${castDeviceNameRef.current || '设备'}`,
          );
          showToast(
            `正在投屏到 ${castDeviceNameRef.current || '设备'}`,
            'success',
          );
        }
      } catch (err) {
        console.error('[Cast] 投屏失败:', err);
        playerRef.current?.notice('❌ 投屏失败，请重试');
        showToast('投屏失败，请重试', 'error');
      }
    }
  };

  useEffect(() => {
    resetAudioTrackState();
    privateProgressPausedRef.current = false;
    pendingPrivateAudioSwitchRef.current = false;
    preferredAudioScopeRef.current = '';
  }, [currentSource, currentId, currentEpisodeIndex, resetAudioTrackState]);

  useEffect(() => {
    if (!isPrivateEmbyLikeSource || !detail) {
      return;
    }

    const rawTracks = detail.private_audio_streams || [];
    if (rawTracks.length < 2) {
      resetAudioTrackState();
      return;
    }

    const mappedTracks = rawTracks
      .map((stream, index) => {
        const parsedIndex = Number(stream.index);
        if (!Number.isFinite(parsedIndex) || parsedIndex < 0) {
          return null;
        }

        return {
          id: Math.floor(parsedIndex),
          name: resolveAudioTrackName(
            stream.display_title,
            stream.language,
            index,
          ),
          lang: stream.language,
          isDefault: Boolean(stream.is_default),
        } as AudioTrack;
      })
      .filter((track): track is AudioTrack => Boolean(track))
      .sort((left, right) => left.id - right.id);

    if (mappedTracks.length < 2) {
      resetAudioTrackState();
      return;
    }

    setAudioTracks(mappedTracks);

    const activeUrl =
      videoUrl ||
      detail.episodes?.[currentEpisodeIndex] ||
      detail.episodes?.[0] ||
      '';
    let selectedTrackIndex = parseAudioStreamIndexFromUrl(activeUrl);
    if (selectedTrackIndex < 0) {
      selectedTrackIndex =
        mappedTracks.find((track) => track.isDefault)?.id ?? mappedTracks[0].id;
    }
    setCurrentAudioTrack(selectedTrackIndex);

    const preferredAudioLang = loadPreferredAudioLang();
    if (!preferredAudioLang) {
      return;
    }

    const scopeKey = `${detail.connector_id || ''}:${detail.source_item_id || ''}`;
    if (preferredAudioScopeRef.current === scopeKey) {
      return;
    }

    preferredAudioScopeRef.current = scopeKey;
    const preferredTrack = mappedTracks.find(
      (track) => normalizeAudioLang(track.lang) === preferredAudioLang,
    );

    if (!preferredTrack || preferredTrack.id === selectedTrackIndex) {
      return;
    }

    const targetUrl = appendAudioStreamIndex(activeUrl, preferredTrack.id);
    setCurrentAudioTrack(preferredTrack.id);
    if (targetUrl && targetUrl !== activeUrl) {
      setVideoUrl(targetUrl);
    }
  }, [
    currentEpisodeIndex,
    detail,
    isPrivateEmbyLikeSource,
    resetAudioTrackState,
    videoUrl,
  ]);

  useEffect(() => {
    if (!videoUrl) {
      return;
    }

    if (isPrivateEmbyLikeSource || isLikelyHlsUrl(videoUrl)) {
      return;
    }

    resetAudioTrackState();
  }, [isPrivateEmbyLikeSource, resetAudioTrackState, videoUrl]);

  const handleAudioTrackSelect = async (track: AudioTrack) => {
    if (typeof track.hlsIndex === 'number') {
      const hls = playerRef.current?.hls;
      if (!hls) {
        return;
      }

      if (hls.audioTrack === track.hlsIndex) {
        return;
      }

      try {
        hls.audioTrack = track.hlsIndex;
        setCurrentAudioTrack(track.hlsIndex);
        savePreferredAudioLang(track.lang);
      } catch (error) {
        console.warn('切换 HLS 音轨失败:', error);
      }
      return;
    }

    if (!isPrivateEmbyLikeSource) {
      return;
    }

    if (track.id === currentAudioTrackRef.current) {
      return;
    }

    const currentTime = playerRef.current?.currentTime || 0;
    resumeTimeRef.current = currentTime;
    setCurrentAudioTrack(track.id);
    savePreferredAudioLang(track.lang);

    const nextUrl = appendAudioStreamIndex(videoUrl, track.id);
    if (!nextUrl || nextUrl === videoUrl) {
      return;
    }

    pendingPrivateAudioSwitchRef.current = true;
    privateProgressPausedRef.current = true;
    setIsAudioTrackSwitching(true);
    setVideoUrl(nextUrl);
  };

  const playerAudioTracks = audioTracks.map((track) => ({
    key: `${track.id}:${track.hlsIndex ?? ''}`,
    label: track.name,
    selected:
      typeof track.hlsIndex === 'number'
        ? track.hlsIndex === currentAudioTrack
        : track.id === currentAudioTrack,
  }));

  const handlePlayerAudioTrackSelect = (key: string) => {
    const selectedTrack = audioTracksRef.current.find(
      (track) => `${track.id}:${track.hlsIndex ?? ''}` === key,
    );
    if (selectedTrack) {
      void handleAudioTrackSelect(selectedTrack);
    }
  };

  const runReloadDanmu = async (options?: {
    manualOverride?: DanmuManualSelection | null;
    successMessage?: string | ((count: number) => string);
    emptyMessage?: string;
    errorMessage?: string;
  }) => {
    if (isDanmuReloadingRef.current) return;

    isDanmuReloadingRef.current = true;
    setIsDanmuReloading(true);
    try {
      const count = await reloadDanmu({
        manualOverride: options?.manualOverride,
      });
      if (count > 0) {
        const successMessage =
          typeof options?.successMessage === 'function'
            ? options.successMessage(count)
            : options?.successMessage;
        showToast(successMessage || `弹幕已刷新，共 ${count} 条`, 'success');
      } else {
        showToast(options?.emptyMessage || '当前影片暂无弹幕（0 条）', 'info');
      }
    } catch (err) {
      console.error('[Danmu] Reload failed:', err);
      showToast(
        err instanceof Error
          ? err.message
          : options?.errorMessage || '刷新弹幕失败',
        'error',
      );
    } finally {
      isDanmuReloadingRef.current = false;
      setIsDanmuReloading(false);
    }
  };

  const handleReloadDanmu = async () => {
    await runReloadDanmu();
  };

  const handleApplyManualDanmuSelection = async (
    selection: DanmuManualSelection,
  ) => {
    setManualDanmuOverrides((prev) => ({
      ...prev,
      [danmuScopeKey]: selection,
    }));
    setIsDanmuManualModalOpen(false);

    await runReloadDanmu({
      manualOverride: selection,
      successMessage: (count) =>
        `已手动匹配为 ${selection.animeTitle} · ${selection.episodeTitle}（${count} 条）`,
      emptyMessage: '手动匹配完成，但该集暂无弹幕',
      errorMessage: '手动匹配弹幕失败',
    });
  };

  const handleClearManualDanmuOverride = async () => {
    if (!activeManualDanmuOverride) {
      showToast('当前未启用手动匹配', 'info');
      return;
    }

    setManualDanmuOverrides((prev) => {
      const next = { ...prev };
      delete next[danmuScopeKey];
      return next;
    });

    await runReloadDanmu({
      manualOverride: null,
      successMessage: '已恢复自动匹配并刷新弹幕',
      emptyMessage: '已恢复自动匹配，本集暂无弹幕',
      errorMessage: '恢复自动匹配失败',
    });
  };

  useEffect(() => {
    setShowDanmuMeta(false);
    autoRetryDanmuScopeRef.current = `pending:${danmuScopeKey}`;
  }, [danmuScopeKey]);

  useEffect(() => {
    if (!showDanmuMeta) return;

    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (danmuMetaWrapRef.current?.contains(target)) return;
      if (danmuMetaToggleRef.current?.contains(target)) return;
      setShowDanmuMeta(false);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowDanmuMeta(false);
      }
    };

    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [showDanmuMeta]);

  useEffect(() => {
    if (danmuLoading) return;
    if (danmuError) return;
    if (!videoDoubanId && !videoTitle) return;
    if (danmuCount > 0) return;

    if (autoRetryDanmuScopeRef.current !== `pending:${danmuScopeKey}`) return;

    autoRetryDanmuScopeRef.current = `running:${danmuScopeKey}`;
    const timer = setTimeout(async () => {
      if (isDanmuReloadingRef.current) {
        autoRetryDanmuScopeRef.current = `done:${danmuScopeKey}`;
        return;
      }
      try {
        const count = await reloadDanmu();
        if (count > 0) {
          showToast(`已自动重试并加载 ${count} 条弹幕`, 'success');
        } else if (shownEmptyDanmuHintRef.current !== danmuScopeKey) {
          shownEmptyDanmuHintRef.current = danmuScopeKey;
          showToast('本集暂未加载到弹幕，可点击右上角刷新或手动匹配', 'info');
        }
      } catch {
        // ignore auto retry errors
      } finally {
        autoRetryDanmuScopeRef.current = `done:${danmuScopeKey}`;
      }
    }, 900);

    return () => clearTimeout(timer);
  }, [
    currentEpisodeIndex,
    danmuCount,
    danmuError,
    danmuLoading,
    danmuScopeKey,
    reloadDanmu,
  ]);

  // -----------------------------------------------------------------------------
  // 工具函数（Utils）
  // -----------------------------------------------------------------------------

  const getSourceEpisodeUrl = useCallback((source: SearchResult) => {
    if (!source.episodes || source.episodes.length === 0) return '';
    return (
      source.episodes[currentEpisodeIndexRef.current] || source.episodes[0]
    );
  }, []);

  const mergeSourceProbeResult = useCallback(
    (
      source: SearchResult,
      result: VideoSourceTestResult,
      options: { force?: boolean } = {},
    ) => {
      const sourceKey = getSourceProbeKey(source);
      setSourceVideoInfoMap((prev) => {
        const next = new Map(prev);
        const previous = next.get(sourceKey);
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
    [],
  );

  const probePlaybackSource = useCallback(
    async (
      source: SearchResult,
      options: {
        force?: boolean;
        timeoutMs?: number;
        signal?: AbortSignal;
        track?: boolean;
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
      if (!force && cached) return cached;

      const probeController = new AbortController();
      const abortFromParent = () => probeController.abort();
      if (signal?.aborted) {
        probeController.abort();
      } else {
        signal?.addEventListener('abort', abortFromParent, { once: true });
      }
      const probeTimer = setTimeout(() => probeController.abort(), timeoutMs);

      if (track) {
        setSourceTestingKeys((prev) => {
          const next = new Set(prev);
          next.add(sourceKey);
          return next;
        });
      }

      try {
        const episodeUrl = getSourceEpisodeUrl(source);
        if (!episodeUrl) {
          const result = buildSourceProbeFailure('没有可用播放地址', 'empty');
          mergeSourceProbeResult(source, result, { force });
          return result;
        }

        const serverProbe = await probePlaybackSourceOnServer(
          episodeUrl,
          source.source,
          timeoutMs,
          probeController.signal,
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
          mergeSourceProbeResult(source, result, { force });
          return result;
        }

        const result: VideoSourceTestResult = {
          ...serverProbe,
          resolvedUrl: playbackUrl,
          mediaType,
          failureKind: inferFailureKind(serverProbe),
        };
        mergeSourceProbeResult(source, result, { force });
        return result;
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          if (signal?.aborted) throw error;
          const result = buildSourceProbePartial(
            '预检超时，播放时继续验证',
            'timeout',
          );
          mergeSourceProbeResult(source, result, { force });
          return result;
        }

        const result = buildSourceProbeFailure(
          error instanceof Error ? error.message : '检测失败',
          'unknown',
        );
        mergeSourceProbeResult(source, result, { force });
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
              timeoutMs: options.timeoutMs,
              signal: controller.signal,
            });
          } catch (error) {
            if (!isAbortError(error) && !controller.signal.aborted) {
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

  // 播放源优选函数
  const preferBestSource = async (
    sources: SearchResult[],
  ): Promise<SearchResult> => {
    if (sources.length === 1) return sources[0];
    sourceProbeScopeRef.current = getSourceProbeScopeKey(
      sources,
      currentEpisodeIndexRef.current,
    );
    const autoProbeTimeoutMs = INITIAL_PREFER_PROBE_TIMEOUT_MS;
    const acceptableStartupMs = INITIAL_PREFER_PROBE_TIMEOUT_MS;

    // 自动优选只需要尽快找到经过媒体分片验证的可播源，避免首播前阻塞在全量测速。
    const concurrency = Math.min(3, sources.length);
    const controller = new AbortController();
    const allResults: Array<{
      source: SearchResult;
      testResult: VideoSourceTestResult;
    }> = [];
    let nextSourceIndex = 0;
    let hasAcceptableResult = false;
    const deadlineTimer = setTimeout(() => {
      controller.abort();
    }, INITIAL_PREFER_MAX_WAIT_MS);

    const probeSource = async (source: SearchResult) => {
      const testResult = await probePlaybackSource(source, {
        force: true,
        timeoutMs: autoProbeTimeoutMs,
        signal: controller.signal,
        track: false,
      });
      return { source, testResult };
    };

    const runProbeWorker = async () => {
      while (!hasAcceptableResult && !controller.signal.aborted) {
        const sourceIndex = nextSourceIndex++;
        if (sourceIndex >= sources.length) return;

        try {
          const result = await probeSource(sources[sourceIndex]);
          if (controller.signal.aborted && hasAcceptableResult) return;
          allResults.push(result);

          if (
            isVerifiedPlaybackResult(result.testResult) &&
            (result.testResult.startupTimeMs || Number.POSITIVE_INFINITY) <=
              acceptableStartupMs
          ) {
            hasAcceptableResult = true;
            controller.abort();
            return;
          }
        } catch (error) {
          if (!isAbortError(error)) {
            console.warn('播放源优选探测失败:', error);
          }
        }
      }
    };

    await Promise.all(
      Array.from({ length: concurrency }, () => runProbeWorker()),
    );
    clearTimeout(deadlineTimer);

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
      console.warn('未找到可确认连通的播放源，使用默认播放源');
      return sources[0];
    }

    const rankedResults = [...selectableResults].sort((a, b) =>
      comparePlaybackMetrics(a.testResult, b.testResult),
    );

    console.log('播放源首播验证排序结果:');
    rankedResults.forEach((result, index) => {
      console.log(
        `${index + 1}. ${
          result.source.source_name
        } - 首片: ${result.testResult.startupTimeMs || 0}ms (${result.testResult.quality}, ${
          result.testResult.loadSpeed
        }, 响应 ${result.testResult.pingTime}ms)`,
      );
    });

    return rankedResults[0].source;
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
    if (sourceProbeScopeRef.current !== scopeKey) {
      sourceProbeScopeRef.current = scopeKey;
      sourceProbeControllerRef.current?.abort();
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
  ]);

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
  };

  const unwrapDirectUrlFromM3u8Proxy = (url: string): string | null => {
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
  };

  const retryCurrentSourceDirectly = (reason: string) => {
    const activeSource = currentSourceRef.current;
    const activeId = currentIdRef.current;
    const episodeIndex = currentEpisodeIndexRef.current;
    if (!activeSource || !activeId || isPrivateLibrarySource(activeSource)) {
      return false;
    }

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
    playbackVisualWatchdogStartedAtRef.current = Date.now();

    playbackVisualWatchdogTimerRef.current = setInterval(() => {
      const player = playerRef.current;
      const video = player?.video as HTMLVideoElement | undefined;
      if (!video || video.paused || video.ended) return;

      if (video.videoWidth > 0 && video.videoHeight > 0) {
        clearPlaybackVisualWatchdog();
        return;
      }

      const hasStarted =
        Number(video.currentTime || player?.currentTime || 0) > 2 ||
        Number(video.duration || player?.duration || 0) > 0;
      if (!hasStarted) return;

      if (
        Date.now() - playbackVisualWatchdogStartedAtRef.current <
        PLAYBACK_VISUAL_WATCHDOG_DELAY_MS
      ) {
        return;
      }

      clearPlaybackVisualWatchdog();
      autoSwitchToNextVerifiedSourceRef.current(
        '当前源音频已播放但没有视频画面，可能是视频编码不兼容',
        'media',
      );
    }, PLAYBACK_VISUAL_WATCHDOG_INTERVAL_MS);
  };

  // Wake Lock 相关函数
  const requestWakeLock = async () => {
    try {
      if ('wakeLock' in navigator) {
        wakeLockRef.current = await (navigator as any).wakeLock.request(
          'screen',
        );
        console.log('Wake Lock 已启用');
      }
    } catch (err) {
      console.warn('Wake Lock 请求失败:', err);
    }
  };

  const releaseWakeLock = async () => {
    try {
      if (wakeLockRef.current) {
        await wakeLockRef.current.release();
        wakeLockRef.current = null;
        console.log('Wake Lock 已释放');
      }
    } catch (err) {
      console.warn('Wake Lock 释放失败:', err);
    }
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

  // 跳过片头片尾配置相关函数
  const handleSkipConfigChange = async (newConfig: {
    enable: boolean;
    intro_time: number;
    outro_time: number;
    preset_id?: string;
    preset_name?: string;
    preset_category?:
      | '通用'
      | '动漫'
      | '欧美剧'
      | '日剧'
      | '韩剧'
      | '综艺'
      | '纪录片';
    preset_pinned?: boolean;
  }) => {
    if (!currentSourceRef.current || !currentIdRef.current) return;

    try {
      setSkipConfig(newConfig);

      // 保存到 localStorage 用于持久化
      const storageKey = `skip_config_${currentSourceRef.current}_${currentIdRef.current}`;
      localStorage.setItem(storageKey, JSON.stringify(newConfig));

      if (!newConfig.enable && !newConfig.intro_time && !newConfig.outro_time) {
        await deleteSkipConfig(currentSourceRef.current, currentIdRef.current);
        localStorage.removeItem(storageKey);
        showToast('已清除跳过设置', 'info');
      } else {
        await saveSkipConfig(
          currentSourceRef.current,
          currentIdRef.current,
          newConfig,
        );

        // 显示 Toast 通知
        const introText =
          newConfig.intro_time > 0
            ? `片头: ${formatTime(newConfig.intro_time)}`
            : '';
        const outroText =
          newConfig.outro_time < 0
            ? `片尾: 提前 ${formatTime(Math.abs(newConfig.outro_time))}`
            : '';
        const separator = introText && outroText ? '\n' : '';
        const message = newConfig.enable
          ? `跳过设置已保存\n${introText}${separator}${outroText}`
          : '跳过功能已关闭';

        showToast(message, 'success');
      }
      console.log('跳过片头片尾配置已保存:', newConfig);
    } catch (err) {
      console.error('保存跳过片头片尾配置失败:', err);
      showToast('保存失败，请重试', 'error');
    }
  };

  const formatTime = (seconds: number): string => {
    if (seconds === 0) return '00:00';

    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainingSeconds = Math.round(seconds % 60);

    if (hours === 0) {
      // 不到一小时，格式为 00:00
      return `${minutes.toString().padStart(2, '0')}:${remainingSeconds
        .toString()
        .padStart(2, '0')}`;
    } else {
      // 超过一小时，格式为 00:00:00
      return `${hours.toString().padStart(2, '0')}:${minutes
        .toString()
        .padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}`;
    }
  };

  // 当集数索引变化时自动更新视频地址
  useEffect(() => {
    void updateVideoUrl(detail, currentEpisodeIndex);
  }, [detail, currentEpisodeIndex]);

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
      return;
    }

    playbackStartupTimerRef.current = setTimeout(() => {
      if (playbackCanPlayRef.current) return;
      const player = playerRef.current;
      const hasStarted =
        Number(player?.currentTime || 0) > 0 ||
        Number(player?.duration || 0) > 0;
      if (hasStarted) return;

      const reason = '首片加载超时，未取得媒体分片';
      if (retryCurrentSourceDirectly(reason)) return;
      autoSwitchToNextVerifiedSourceRef.current(reason);
    }, PLAYBACK_STARTUP_FAILOVER_MS);

    return () => {
      if (playbackStartupTimerRef.current) {
        clearTimeout(playbackStartupTimerRef.current);
        playbackStartupTimerRef.current = null;
      }
    };
  }, [currentEpisodeIndex, currentId, currentSource, loading, videoUrl]);

  // 进入页面时直接获取全部源信息
  useEffect(() => {
    const fetchSourceDetail = async (
      source: string,
      id: string,
    ): Promise<SearchResult[]> => {
      try {
        const detailResponse = await fetch(
          `/api/detail?source=${source}&id=${id}`,
        );
        if (!detailResponse.ok) {
          throw new Error('获取视频详情失败');
        }
        const detailData = (await detailResponse.json()) as SearchResult;
        setAvailableSources([detailData]);
        return [detailData];
      } catch (err) {
        console.error('获取视频详情失败:', err);
        return [];
      } finally {
        setSourceSearchLoading(false);
      }
    };
    const fetchSourcesData = async (query: string): Promise<SearchResult[]> => {
      // 根据搜索词获取全部源信息
      try {
        const response = await fetch(
          `/api/search?q=${encodeURIComponent(query.trim())}`,
        );
        if (!response.ok) {
          throw new Error('搜索失败');
        }
        const data = await response.json();

        // 处理搜索结果，根据规则过滤
        const results = data.results.filter(
          (result: SearchResult) =>
            result.title.replaceAll(' ', '').toLowerCase() ===
              videoTitleRef.current.replaceAll(' ', '').toLowerCase() &&
            matchesRequestedYear(result.year || '', videoYearRef.current) &&
            (searchType
              ? (searchType === 'tv' && result.episodes.length > 1) ||
                (searchType === 'movie' && result.episodes.length === 1)
              : true),
        );
        setAvailableSources(results);
        return results;
      } catch (err) {
        setSourceSearchError(err instanceof Error ? err.message : '搜索失败');
        setAvailableSources([]);
        return [];
      } finally {
        setSourceSearchLoading(false);
      }
    };

    const initAll = async () => {
      if (!currentSource && !currentId && !videoTitle && !searchTitle) {
        setError('缺少必要参数');
        setLoading(false);
        return;
      }
      setLoading(true);
      setLoadingStage(currentSource && currentId ? 'fetching' : 'searching');
      setLoadingMessage(
        currentSource && currentId
          ? '🎬 正在获取视频详情...'
          : '🔍 正在搜索播放源...',
      );

      let sourcesInfo = await fetchSourcesData(searchTitle || videoTitle);
      if (
        currentSource &&
        currentId &&
        !sourcesInfo.some(
          (source) =>
            source.source === currentSource && source.id === currentId,
        )
      ) {
        sourcesInfo = await fetchSourceDetail(currentSource, currentId);
      }
      if (sourcesInfo.length === 0) {
        setError('未找到匹配结果');
        setLoading(false);
        return;
      }

      let detailData: SearchResult = sourcesInfo[0];
      // 指定源和id且无需优选
      if (currentSource && currentId && !needPreferRef.current) {
        const target = sourcesInfo.find(
          (source) =>
            source.source === currentSource && source.id === currentId,
        );
        if (target) {
          detailData = target;
        } else {
          setError('未找到匹配结果');
          setLoading(false);
          return;
        }
      }

      // 未指定源和 id 或需要优选，且开启优选开关
      if (
        (!currentSource || !currentId || needPreferRef.current) &&
        optimizationEnabled
      ) {
        setLoadingStage('preferring');
        setLoadingMessage('⚡ 正在优选最佳播放源...');

        detailData = await preferBestSource(sourcesInfo);
      }

      console.log(detailData.source, detailData.id);

      setNeedPrefer(false);
      setCurrentSource(detailData.source);
      setCurrentId(detailData.id);
      setVideoYear(detailData.year);
      setVideoTitle(detailData.title || videoTitleRef.current);
      setVideoCover(detailData.poster);
      setVideoDoubanId(detailData.douban_id || 0);
      setVideoTmdbId(detailData.tmdb_id || 0);
      setDetail(detailData);
      if (currentEpisodeIndex >= detailData.episodes.length) {
        setCurrentEpisodeIndex(0);
      }

      // 规范URL参数
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set('source', detailData.source);
      newUrl.searchParams.set('id', detailData.id);
      newUrl.searchParams.set('year', detailData.year);
      newUrl.searchParams.set('title', detailData.title);
      newUrl.searchParams.delete('prefer');
      window.history.replaceState({}, '', newUrl.toString());

      setLoadingStage('ready');
      setLoadingMessage('✨ 准备就绪，即将开始播放...');

      // 短暂延迟让用户看到完成状态
      setTimeout(() => {
        setLoading(false);
      }, 1000);
    };

    initAll();
  }, []);

  // 播放记录处理
  useEffect(() => {
    // 仅在初次挂载时检查播放记录
    const initFromHistory = async () => {
      if (!currentSource || !currentId) return;

      try {
        const allRecords = await getAllPlayRecords();
        const storageSource = getPlayRecordStorageSource(
          currentSource,
          currentId,
        );
        const key = generateStorageKey(storageSource, currentId);
        const record = allRecords[key];

        if (record) {
          const targetIndex = record.index - 1;
          const targetTime = record.play_time;

          // 更新当前选集索引
          if (targetIndex !== currentEpisodeIndex) {
            setCurrentEpisodeIndex(targetIndex);
          }

          // 保存待恢复的播放进度，待播放器就绪后跳转
          resumeTimeRef.current = targetTime;
        }
      } catch (err) {
        console.error('读取播放记录失败:', err);
      }
    };

    initFromHistory();
  }, []);

  // 跳过片头片尾配置处理
  useEffect(() => {
    // 仅在初次挂载时检查跳过片头片尾配置
    const initSkipConfig = async () => {
      if (!currentSource || !currentId) return;

      try {
        // 首先从 localStorage 读取
        const storageKey = `skip_config_${currentSource}_${currentId}`;
        const localConfig = localStorage.getItem(storageKey);

        if (localConfig) {
          const config = JSON.parse(localConfig);
          setSkipConfig(config);
          console.log('从 localStorage 恢复跳过配置:', config);
        } else {
          // 如果 localStorage 没有，再尝试从数据库读取
          const config = await getSkipConfig(currentSource, currentId);
          if (config) {
            setSkipConfig(config);
            // 同步到 localStorage
            localStorage.setItem(storageKey, JSON.stringify(config));
          }
        }
      } catch (err) {
        console.error('读取跳过片头片尾配置失败:', err);
      }
    };

    initSkipConfig();
  }, [currentSource, currentId]);

  // 处理换源
  const handleSourceChange = async (
    newSource: string,
    newId: string,
    newTitle: string,
  ) => {
    try {
      // 显示换源加载状态
      setVideoLoadingStage('sourceChanging');
      setIsVideoLoading(true);

      // 记录当前播放进度（仅在同一集数切换时恢复）
      const currentPlayTime = playerRef.current?.currentTime || 0;
      console.log('换源前当前播放时间:', currentPlayTime);

      // 清除前一个历史记录
      if (currentSourceRef.current && currentIdRef.current) {
        try {
          const previousStorageSource = getPlayRecordStorageSource(
            currentSourceRef.current,
            currentIdRef.current,
          );
          await deletePlayRecord(previousStorageSource, currentIdRef.current);
          console.log('已清除前一个播放记录');
        } catch (err) {
          console.error('清除播放记录失败:', err);
        }
      }

      // 清除并设置下一个跳过片头片尾配置
      if (currentSourceRef.current && currentIdRef.current) {
        try {
          await deleteSkipConfig(
            currentSourceRef.current,
            currentIdRef.current,
          );
          await saveSkipConfig(newSource, newId, skipConfigRef.current);
        } catch (err) {
          console.error('清除跳过片头片尾配置失败:', err);
        }
      }

      const newDetail = availableSources.find(
        (source) => source.source === newSource && source.id === newId,
      );
      if (!newDetail) {
        setError('未找到匹配结果');
        return;
      }

      // 尝试跳转到当前正在播放的集数
      let targetIndex = currentEpisodeIndex;

      // 如果当前集数超出新源的范围，则跳转到第一集
      if (!newDetail.episodes || targetIndex >= newDetail.episodes.length) {
        targetIndex = 0;
      }

      // 如果仍然是同一集数且播放进度有效，则在播放器就绪后恢复到原始进度
      if (targetIndex !== currentEpisodeIndex) {
        resumeTimeRef.current = 0;
      } else if (
        (!resumeTimeRef.current || resumeTimeRef.current === 0) &&
        currentPlayTime > 1
      ) {
        resumeTimeRef.current = currentPlayTime;
      }

      // 更新URL参数（不刷新页面）
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set('source', newSource);
      newUrl.searchParams.set('id', newId);
      newUrl.searchParams.set('year', newDetail.year);
      window.history.replaceState({}, '', newUrl.toString());

      setVideoTitle(newDetail.title || newTitle);
      setVideoYear(newDetail.year);
      setVideoCover(newDetail.poster);
      setVideoDoubanId(newDetail.douban_id || 0);
      setVideoTmdbId(newDetail.tmdb_id || 0);
      setCurrentSource(newSource);
      setCurrentId(newId);
      setDetail(newDetail);
      setCurrentEpisodeIndex(targetIndex);
    } catch (err) {
      // 隐藏换源加载状态
      setIsVideoLoading(false);
      setError(err instanceof Error ? err.message : '换源失败');
    }
  };

  useEffect(() => {
    autoSwitchToNextVerifiedSourceRef.current = (
      reason: string,
      failureKind: VideoSourceFailureKind = 'fragment',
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

      const currentDetail = availableSources.find(
        (source) => source.source === activeSource && source.id === activeId,
      );
      if (currentDetail) {
        mergeSourceProbeResult(
          currentDetail,
          buildSourceProbeFailure(reason, failureKind, {
            resolvedUrl: videoUrl,
            mediaType: isLikelyHlsUrl(videoUrl) ? 'hls' : 'unknown',
          }),
          { force: true },
        );
      }

      const candidatePool = availableSources.filter((source) => {
        if (source.source === activeSource && source.id === activeId) {
          return false;
        }
        if (!source.episodes?.[episodeIndex] && !source.episodes?.[0]) {
          return false;
        }
        const failureKey = `${source.source}-${source.id}-${episodeIndex}`;
        return !playbackFailureKeysRef.current.has(failureKey);
      });

      const verifiedCandidates = candidatePool
        .filter((source) => {
          return isVerifiedPlaybackResult(
            sourceVideoInfoMapRef.current.get(getSourceProbeKey(source)),
          );
        })
        .sort((a, b) =>
          comparePlaybackMetrics(
            sourceVideoInfoMapRef.current.get(getSourceProbeKey(a)),
            sourceVideoInfoMapRef.current.get(getSourceProbeKey(b)),
          ),
        );
      const fallbackCandidates =
        verifiedCandidates.length > 0
          ? verifiedCandidates
          : candidatePool
              .filter((source) =>
                isPlayableFallbackResult(
                  sourceVideoInfoMapRef.current.get(getSourceProbeKey(source)),
                ),
              )
              .sort((a, b) =>
                comparePlaybackMetrics(
                  sourceVideoInfoMapRef.current.get(getSourceProbeKey(a)),
                  sourceVideoInfoMapRef.current.get(getSourceProbeKey(b)),
                ),
              );

      const nextSource = fallbackCandidates[0];
      if (!nextSource) {
        setIsVideoLoading(false);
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
      void handleSourceChange(
        nextSource.source,
        nextSource.id,
        nextSource.title,
      );
      return true;
    };
  });

  useEffect(() => {
    document.addEventListener('keydown', handleKeyboardShortcuts);
    return () => {
      document.removeEventListener('keydown', handleKeyboardShortcuts);
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 集数切换
  // ---------------------------------------------------------------------------
  // 处理集数切换
  const handleEpisodeChange = (episodeNumber: number) => {
    if (episodeNumber >= 0 && episodeNumber < totalEpisodes) {
      // 在更换集数前保存当前播放进度
      if (playerRef.current && playerRef.current.paused) {
        saveCurrentPlayProgress();
      }
      setCurrentEpisodeIndex(episodeNumber);
    }
  };

  const handlePreviousEpisode = () => {
    const d = detailRef.current;
    const idx = currentEpisodeIndexRef.current;
    if (d && d.episodes && idx > 0) {
      if (playerRef.current && !playerRef.current.paused) {
        saveCurrentPlayProgress();
      }
      setCurrentEpisodeIndex(idx - 1);
    }
  };

  const handleNextEpisode = () => {
    const d = detailRef.current;
    const idx = currentEpisodeIndexRef.current;
    if (d && d.episodes && idx < d.episodes.length - 1) {
      if (playerRef.current && !playerRef.current.paused) {
        saveCurrentPlayProgress();
      }
      setCurrentEpisodeIndex(idx + 1);
    }
  };

  // ---------------------------------------------------------------------------
  // 键盘快捷键
  // ---------------------------------------------------------------------------
  // 处理全局快捷键
  const handleKeyboardShortcuts = (e: KeyboardEvent) => {
    // 忽略输入框中的按键事件
    if (
      (e.target as HTMLElement).tagName === 'INPUT' ||
      (e.target as HTMLElement).tagName === 'TEXTAREA'
    )
      return;

    // 播放/暂停、快进快退、音量、全屏、? 等快捷键在 DecoPlayer 内部处理，
    // 这里只保留页面级的换集快捷键。

    // Alt + 左箭头 = 上一集
    if (e.altKey && e.key === 'ArrowLeft') {
      if (detailRef.current && currentEpisodeIndexRef.current > 0) {
        handlePreviousEpisode();
        e.preventDefault();
      }
    }

    // Alt + 右箭头 = 下一集
    if (e.altKey && e.key === 'ArrowRight') {
      const d = detailRef.current;
      const idx = currentEpisodeIndexRef.current;
      if (d && idx < d.episodes.length - 1) {
        handleNextEpisode();
        e.preventDefault();
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 播放记录相关
  // ---------------------------------------------------------------------------
  // 保存播放进度
  const saveCurrentPlayProgress = async () => {
    if (
      !playerRef.current ||
      !currentSourceRef.current ||
      !currentIdRef.current ||
      !videoTitleRef.current ||
      !detailRef.current?.source_name
    ) {
      return;
    }

    const player = playerRef.current;
    const currentTime = player.currentTime || 0;
    const duration = player.duration || 0;

    // 如果播放时间太短（少于5秒）或者视频时长无效，不保存
    if (currentTime < 1 || !duration) {
      return;
    }

    try {
      const storageSource = getPlayRecordStorageSource(
        currentSourceRef.current,
        currentIdRef.current,
      );

      await savePlayRecord(storageSource, currentIdRef.current, {
        title: videoTitleRef.current,
        source_name: detailRef.current?.source_name || '',
        year: detailRef.current?.year,
        cover: detailRef.current?.poster || '',
        index: currentEpisodeIndexRef.current + 1, // 转换为1基索引
        total_episodes: detailRef.current?.episodes.length || 1,
        play_time: Math.floor(currentTime),
        total_time: Math.floor(duration),
        save_time: Date.now(),
        search_title: searchTitle || videoTitleRef.current,
      });

      if (isPrivateLibrarySource(currentSourceRef.current)) {
        const { connectorId } = getPrivatePlaybackIdentity();
        if (connectorId) {
          try {
            await deletePlayRecord(
              `private-progress:${connectorId}`,
              currentIdRef.current,
            );
          } catch {
            // Ignore legacy cleanup failures.
          }
        }
      }

      lastSaveTimeRef.current = Date.now();
      console.log('播放进度已保存:', {
        title: videoTitleRef.current,
        episode: currentEpisodeIndexRef.current + 1,
        year: detailRef.current?.year,
        progress: `${Math.floor(currentTime)}/${Math.floor(duration)}`,
      });
    } catch (err) {
      console.error('保存播放进度失败:', err);
    }
  };

  const reportPrivateLibraryProgress = async (
    event: 'progress' | 'stopped' | 'played' = 'progress',
    force = false,
  ) => {
    if (
      !isPrivateLibrarySource(currentSourceRef.current) ||
      !playerRef.current
    ) {
      return;
    }

    if (event === 'progress' && !force && privateProgressPausedRef.current) {
      return;
    }

    const now = Date.now();
    if (!force && now - privateProgressSyncRef.current < 30_000) {
      return;
    }

    const { connectorId, sourceItemId } = getPrivatePlaybackIdentity();
    if (!connectorId || !sourceItemId) {
      return;
    }

    const currentTime = Math.max(0, playerRef.current.currentTime || 0);
    const duration = Math.max(0, playerRef.current.duration || 0);

    const payload = {
      connectorId,
      sourceItemId,
      event,
      positionTicks: Math.floor(currentTime * 10_000_000),
      runtimeTicks: Math.floor(duration * 10_000_000),
      paused: Boolean(playerRef.current.paused),
    };

    try {
      await fetch('/api/private-library/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: event !== 'progress',
      });
      privateProgressSyncRef.current = now;
    } catch (error) {
      console.warn('私人影库进度同步失败:', error);
    }
  };

  useEffect(() => {
    // 页面即将卸载时保存播放进度和清理资源
    const handleBeforeUnload = () => {
      saveCurrentPlayProgress();
      reportPrivateLibraryProgress('stopped', true);
      releaseWakeLock();
      cleanupPlayer();
    };

    // 页面可见性变化时保存播放进度和释放 Wake Lock
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        saveCurrentPlayProgress();
        reportPrivateLibraryProgress('stopped', true);
        releaseWakeLock();
      } else if (document.visibilityState === 'visible') {
        // 页面重新可见时，如果正在播放则重新请求 Wake Lock
        if (playerRef.current && !playerRef.current.paused) {
          requestWakeLock();
        }
      }
    };

    // 添加事件监听器
    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      // 清理事件监听器
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [currentEpisodeIndex, detail, playerRef.current]);

  // 清理定时器
  useEffect(() => {
    return () => {
      if (saveIntervalRef.current) {
        clearInterval(saveIntervalRef.current);
      }
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 收藏相关
  // ---------------------------------------------------------------------------
  // 每当 source 或 id 变化时检查收藏状态
  useEffect(() => {
    if (!currentSource || !currentId) return;
    (async () => {
      try {
        const fav = await isFavorited(currentSource, currentId);
        setFavorited(fav);
      } catch (err) {
        console.error('检查收藏状态失败:', err);
      }
    })();
  }, [currentSource, currentId]);

  // 监听收藏数据更新事件
  useEffect(() => {
    if (!currentSource || !currentId) return;

    const unsubscribe = subscribeToDataUpdates(
      'favoritesUpdated',
      (favorites: Record<string, any>) => {
        const key = generateStorageKey(currentSource, currentId);
        const isFav = !!favorites[key];
        setFavorited(isFav);
      },
    );

    return unsubscribe;
  }, [currentSource, currentId]);

  useEffect(() => {
    if (!currentSource || !currentId) {
      setBangumiSubscribed(false);
      return;
    }

    setBangumiSubscribed(isSubscribed(currentSource, currentId));
  }, [bangumiSubscriptions, currentSource, currentId, isSubscribed]);

  // 切换收藏
  const handleToggleFavorite = async () => {
    if (
      !videoTitleRef.current ||
      !detailRef.current ||
      !currentSourceRef.current ||
      !currentIdRef.current
    )
      return;

    try {
      if (favorited) {
        // 如果已收藏，删除收藏
        await deleteFavorite(currentSourceRef.current, currentIdRef.current);
        setFavorited(false);
      } else {
        // 如果未收藏，添加收藏
        await saveFavorite(currentSourceRef.current, currentIdRef.current, {
          title: videoTitleRef.current,
          source_name: detailRef.current?.source_name || '',
          year: detailRef.current?.year,
          cover: detailRef.current?.poster || '',
          total_episodes: detailRef.current?.episodes.length || 1,
          save_time: Date.now(),
          search_title: searchTitle,
        });
        setFavorited(true);
      }
    } catch (err) {
      console.error('切换收藏失败:', err);
    }
  };

  const handleToggleBangumiSubscription = async () => {
    if (
      !videoTitleRef.current ||
      !detailRef.current ||
      !currentSourceRef.current ||
      !currentIdRef.current
    ) {
      showToast('当前影片信息不完整，无法追番', 'error');
      return;
    }

    const subscriptionId = createBangumiSubscriptionId(
      currentSourceRef.current,
      currentIdRef.current,
    );

    try {
      if (bangumiSubscribed) {
        unsubscribe(subscriptionId);
        setBangumiSubscribed(false);
        showToast('已取消追番缓存', 'info');
        return;
      }

      await subscribeFromDetail({
        source: currentSourceRef.current,
        videoId: currentIdRef.current,
        fallbackTitle: videoTitleRef.current,
        detail: detailRef.current,
        searchTitle,
      });
      setBangumiSubscribed(true);
      showToast('已加入追番缓存', 'success');
    } catch (err) {
      console.error('切换追番缓存失败:', err);
      showToast('追番缓存操作失败', 'error');
    }
  };

  const enqueueEpisodeDownload = async (channel: 'browser' | 'ffmpeg') => {
    if (!videoUrl) {
      showToast('当前播放地址不可下载', 'error');
      return;
    }

    const episodeLabel =
      detail?.episodes_titles?.[currentEpisodeIndex] ||
      `第${currentEpisodeIndex + 1}集`;

    const { sourceUrl, referer, origin } = normalizeDownloadSource(videoUrl);

    try {
      await enqueueDownload({
        title: `${videoTitle || detail?.title || '视频'} ${episodeLabel}`,
        sourceUrl,
        channel,
        referer,
        origin,
        ua: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
      });
      showToast('已加入下载队列', 'success');
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : '加入下载任务失败',
        'error',
      );
    }
  };

  const handleDownloadCurrentEpisode = async () => {
    await enqueueEpisodeDownload('browser');
  };

  const handleFfmpegDownloadCurrentEpisode = async () => {
    await enqueueEpisodeDownload('ffmpeg');
  };

  // ---------------------------------------------------------------------------
  // 播放器回调（DecoPlayer）
  // ---------------------------------------------------------------------------
  const resetPendingPrivateAudioSwitch = () => {
    if (!pendingPrivateAudioSwitchRef.current) return;
    pendingPrivateAudioSwitchRef.current = false;
    privateProgressPausedRef.current = false;
    setIsAudioTrackSwitching(false);
  };

  const handlePlayerReady = () => {
    setError(null);
    const player = playerRef.current;
    if (!player) return;
    // 恢复上次的音量，之后以 volumechange 持续记录
    player.volume = lastVolumeRef.current;
    if (!player.paused) {
      requestWakeLock();
    }
  };

  const handlePlayerPlay = () => {
    requestWakeLock();
    startPlaybackVisualWatchdog();
  };

  const handlePlayerPause = () => {
    releaseWakeLock();
    clearPlaybackVisualWatchdog();
    // 换源/换集重置期间触发的暂停不保存，避免把旧进度写到新集上
    if (!playbackCanPlayRef.current) return;
    saveCurrentPlayProgress();
    reportPrivateLibraryProgress('progress', true);
  };

  const handlePlayerEnded = () => {
    releaseWakeLock();
    clearPlaybackVisualWatchdog();
    reportPrivateLibraryProgress('played', true);
    // 自动下一集由 DecoPlayer 的「下一集」卡片处理（用户取消后不再自动跳）
  };

  const handlePlayerLoadedData = () => {
    markPlaybackVisible();
  };

  const handlePlayerPlaying = () => {
    markPlaybackVisible();
    startPlaybackVisualWatchdog();
  };

  // 视频可播放时恢复播放进度更可靠
  const handlePlayerCanPlay = () => {
    markPlaybackVisible();
    const player = playerRef.current;
    if (!player) return;

    // 若存在需要恢复的播放进度，则跳转
    if (resumeTimeRef.current && resumeTimeRef.current > 0) {
      try {
        const duration = player.duration || 0;
        let target = resumeTimeRef.current;
        if (duration && target >= duration - 2) {
          target = Math.max(0, duration - 5);
        }
        player.currentTime = target;
        if (target >= 5) {
          player.showResumeNotice(target);
        }
        console.log('成功恢复播放进度到:', resumeTimeRef.current);
      } catch (err) {
        console.warn('恢复播放进度失败:', err);
      }
    }
    resumeTimeRef.current = null;

    setTimeout(() => {
      const current = playerRef.current;
      if (!current) return;
      if (Math.abs(current.volume - lastVolumeRef.current) > 0.01) {
        current.volume = lastVolumeRef.current;
      }
      if (Math.abs(current.playbackRate - lastPlaybackRateRef.current) > 0.01) {
        current.playbackRate = lastPlaybackRateRef.current;
      }
    }, 0);

    resetPendingPrivateAudioSwitch();

    // 隐藏换源加载状态
    setIsVideoLoading(false);
  };

  const handlePlayerVolumeChange = (volume: number) => {
    lastVolumeRef.current = volume;
    try {
      localStorage.setItem(PLAYER_VOLUME_KEY, String(volume));
    } catch {
      // ignore
    }
  };

  const handlePlayerRateChange = (rate: number) => {
    lastPlaybackRateRef.current = sanitizePlaybackRate(rate);
    try {
      localStorage.setItem(
        PLAYER_PLAYBACK_RATE_KEY,
        String(lastPlaybackRateRef.current),
      );
    } catch {
      // ignore
    }
  };

  const handlePlayerTimeUpdate = (currentTime: number, duration: number) => {
    const player = playerRef.current;
    if (!player) return;
    const now = Date.now();

    // 跳过片头片尾，检查频率限制为 1.5 秒一次
    const skip = skipConfigRef.current;
    if (skip.enable && now - lastSkipCheckRef.current >= 1500) {
      lastSkipCheckRef.current = now;

      // 跳过片头
      if (
        skip.intro_time > 0 &&
        currentTime < skip.intro_time &&
        currentTime > 0.5 // 避免刚开始播放就触发
      ) {
        console.log('跳过片头: 从', currentTime, '跳到', skip.intro_time);
        player.currentTime = skip.intro_time;
        player.notice(`已跳过片头，跳到 ${formatTime(skip.intro_time)}`);
      }

      // 跳过片尾
      if (
        skip.outro_time < 0 &&
        duration > 0 &&
        currentTime >= duration + skip.outro_time &&
        currentTime < duration - 1 // 避免在最后一秒重复触发
      ) {
        console.log('跳过片尾: 在', currentTime, '触发跳转');
        if (
          currentEpisodeIndexRef.current <
          (detailRef.current?.episodes?.length || 1) - 1
        ) {
          player.notice('已跳过片尾，自动播放下一集');
          setTimeout(() => {
            handleNextEpisode();
          }, 500);
        } else {
          player.notice('已跳过片尾（已是最后一集）');
          player.pause();
        }
      }
    }

    // 定时保存播放进度
    let interval = 5000;
    if (process.env.NEXT_PUBLIC_STORAGE_TYPE === 'upstash') {
      interval = 20000;
    }
    if (now - lastSaveTimeRef.current > interval) {
      saveCurrentPlayProgress();
      lastSaveTimeRef.current = now;
    }
    reportPrivateLibraryProgress('progress');
  };

  const handlePlayerError = ({ message }: { message: string }) => {
    console.error('播放器错误:', message);
    resetPendingPrivateAudioSwitch();
    // hls.js 的致命错误由 hls 事件处理器统一处理（含一次恢复重试），
    // 这里只处理原生播放路径，避免两边重复触发换源
    if (playerRef.current?.hls) return;
    if ((playerRef.current?.currentTime || 0) > 0) return;
    const reason = '播放器无法加载当前播放源';
    if (retryCurrentSourceDirectly(reason)) return;
    autoSwitchToNextVerifiedSourceRef.current(reason);
  };

  // hls.js 实例在换源时复用，所以事件处理器通过 ref 读取最新闭包
  const handleHlsManifestParsed = (hls: Hls, data: any) => {
    const unsupportedCodec = findUnsupportedHlsVideoCodec(
      data?.levels || hls.levels,
    );
    if (unsupportedCodec) {
      hls.stopLoad();
      autoSwitchToNextVerifiedSourceRef.current(
        `当前源视频编码 ${unsupportedCodec} 浏览器不支持`,
        'media',
      );
      return;
    }

    markPlaybackCanStart();
  };

  const handleHlsAudioTracksUpdated = (
    hls: Hls,
    data: { audioTracks?: HlsAudioTrackEntry[] },
  ) => {
    const nextTracks = (
      Array.isArray(data?.audioTracks)
        ? data.audioTracks
        : Array.isArray(hls.audioTracks)
          ? hls.audioTracks
          : []
    ) as HlsAudioTrackEntry[];

    if (nextTracks.length < 2) {
      resetAudioTrackState();
      return;
    }

    const mappedTracks: AudioTrack[] = nextTracks.map((track, index) => ({
      id:
        typeof track.id === 'number' && Number.isFinite(track.id)
          ? track.id
          : index,
      name: resolveAudioTrackName(track.name, track.lang, index),
      lang: track.lang,
      isDefault: Boolean(track.default),
      hlsIndex: index,
    }));

    setAudioTracks(mappedTracks);
    const activeHlsIndex = resolveActiveHlsTrackIndex(hls, mappedTracks);
    const fallbackHlsIndex =
      mappedTracks.find((track) => track.isDefault)?.hlsIndex ??
      mappedTracks[0].hlsIndex ??
      -1;
    setCurrentAudioTrack(
      activeHlsIndex >= 0 ? activeHlsIndex : fallbackHlsIndex,
    );

    const preferredAudioLang = loadPreferredAudioLang();
    if (!preferredAudioLang) {
      return;
    }

    const preferredTrack = mappedTracks.find(
      (track) => normalizeAudioLang(track.lang) === preferredAudioLang,
    );

    if (
      preferredTrack &&
      typeof preferredTrack.hlsIndex === 'number' &&
      preferredTrack.hlsIndex !==
        (activeHlsIndex >= 0 ? activeHlsIndex : fallbackHlsIndex)
    ) {
      hls.audioTrack = preferredTrack.hlsIndex;
    }
  };

  const handleHlsAudioTrackSwitched = (
    hls: Hls,
    data: HlsAudioTrackSwitchPayload,
  ) => {
    const switchedIndex = resolveActiveHlsTrackIndex(
      hls,
      audioTracksRef.current,
      data,
    );

    setCurrentAudioTrack(switchedIndex);
    const switchedTrack = audioTracksRef.current.find(
      (track) => track.hlsIndex === switchedIndex,
    );
    savePreferredAudioLang(switchedTrack?.lang);
  };

  const handleHlsError = (hls: Hls, data: any) => {
    console.error('HLS Error:', data);
    if (!data?.fatal) return;

    const details = String(data?.details || '');
    const failFast =
      /manifest|levelLoadError|levelLoadTimeOut|keyLoadError/i.test(details);
    const message = /manifest/i.test(details)
      ? '播放清单不可访问或格式异常'
      : /frag/i.test(details)
        ? '媒体分片加载失败，源不稳定'
        : /buffer|media|codec/i.test(details)
          ? '浏览器解码失败，源可能不兼容'
          : 'HLS 加载失败';
    const hlsFailureKind: VideoSourceFailureKind = /buffer|media|codec/i.test(
      details,
    )
      ? 'media'
      : 'fragment';

    // 这里不能 destroy：实例由播放器持有，换源时还会复用，只停止加载即可
    switch (data.type) {
      case Hls.ErrorTypes.NETWORK_ERROR:
        if (!failFast && hlsRecoveryRef.current.network < 1) {
          hlsRecoveryRef.current.network += 1;
          console.log('网络错误，尝试恢复...');
          hls.startLoad();
          return;
        }
        hls.stopLoad();
        if (retryCurrentSourceDirectly(message)) return;
        autoSwitchToNextVerifiedSourceRef.current(message, hlsFailureKind);
        break;
      case Hls.ErrorTypes.MEDIA_ERROR:
        if (hlsRecoveryRef.current.media < 1) {
          hlsRecoveryRef.current.media += 1;
          console.log('媒体错误，尝试恢复...');
          hls.recoverMediaError();
          return;
        }
        hls.stopLoad();
        autoSwitchToNextVerifiedSourceRef.current(message, 'media');
        break;
      default:
        console.log('无法恢复的错误');
        hls.stopLoad();
        autoSwitchToNextVerifiedSourceRef.current(message, hlsFailureKind);
        break;
    }
  };

  const hlsHandlersRef = useRef({
    manifestParsed: handleHlsManifestParsed,
    audioTracksUpdated: handleHlsAudioTracksUpdated,
    audioTrackSwitched: handleHlsAudioTrackSwitched,
    error: handleHlsError,
  });
  hlsHandlersRef.current = {
    manifestParsed: handleHlsManifestParsed,
    audioTracksUpdated: handleHlsAudioTracksUpdated,
    audioTrackSwitched: handleHlsAudioTrackSwitched,
    error: handleHlsError,
  };

  const handleHlsInstance = (hls: Hls) => {
    hls.on(Hls.Events.MANIFEST_PARSED, (_event: string, data: any) =>
      hlsHandlersRef.current.manifestParsed(hls, data),
    );
    hls.on(Hls.Events.FRAG_BUFFERED, () => markPlaybackCanStart());
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_event: string, data: any) =>
      hlsHandlersRef.current.audioTracksUpdated(hls, data),
    );
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event: string, data: any) =>
      hlsHandlersRef.current.audioTrackSwitched(hls, data),
    );
    hls.on(Hls.Events.ERROR, (_event: string, data: any) =>
      hlsHandlersRef.current.error(hls, data),
    );
  };

  // ---------------------------------------------------------------------------
  // 播放器设置面板、音轨、投屏等传给 DecoPlayer 的数据
  // ---------------------------------------------------------------------------
  const handleToggleBlockAd = () => {
    // 开关只改标记，HLS 加载器每次请求都会读取，下一次加载片源时生效
    const next = !blockAdEnabledRef.current;
    try {
      localStorage.setItem('enable_blockad', String(next));
    } catch {
      // ignore
    }
    blockAdEnabledRef.current = next;
    setBlockAdEnabled(next);
    showToast(
      next
        ? '去广告已开启（下次加载片源时生效）'
        : '去广告已关闭（下次加载片源时生效）',
      'info',
    );
  };

  const playerSettingItems: PlayerSettingItem[] = [
    {
      id: 'block-ad',
      label: '去广告',
      type: 'switch',
      checked: blockAdEnabled,
      onSelect: handleToggleBlockAd,
    },
    {
      id: 'skip-enable',
      label: '跳过片头片尾',
      type: 'switch',
      checked: skipConfig.enable,
      onSelect: () =>
        handleSkipConfigChange({
          ...skipConfigRef.current,
          enable: !skipConfigRef.current.enable,
        }),
    },
    {
      id: 'skip-clear',
      label: '删除跳过配置',
      type: 'action',
      onSelect: () =>
        handleSkipConfigChange({ enable: false, intro_time: 0, outro_time: 0 }),
    },
    {
      id: 'skip-intro',
      label: '设置片头',
      type: 'action',
      value:
        skipConfig.intro_time === 0
          ? '未设置'
          : formatTime(skipConfig.intro_time),
      onSelect: () => {
        const currentTime = playerRef.current?.currentTime || 0;
        if (currentTime > 0) {
          handleSkipConfigChange({
            ...skipConfigRef.current,
            intro_time: currentTime,
          });
        }
      },
    },
    {
      id: 'skip-outro',
      label: '设置片尾',
      type: 'action',
      value:
        skipConfig.outro_time >= 0
          ? '未设置'
          : `-${formatTime(-skipConfig.outro_time)}`,
      onSelect: () => {
        const player = playerRef.current;
        const outroTime = player ? -(player.duration - player.currentTime) : 0;
        if (outroTime < 0) {
          handleSkipConfigChange({
            ...skipConfigRef.current,
            outro_time: outroTime,
          });
        }
      },
    },
  ];

  const playerCast: PlayerCast = {
    state: castConnected
      ? 'connected'
      : castAvailable
        ? 'available'
        : 'unavailable',
    label: castConnected
      ? `正在投屏到 ${castDeviceName || '设备'}，点击断开`
      : castAvailable
        ? '投屏到电视'
        : '投屏 (Chromecast)',
    onClick: handleCastClick,
  };

  // 手机上选集、换源用底部面板（原生 dialog）
  const [isMobileSheetOpen, setIsMobileSheetOpen] = useState(false);
  const [isNarrowScreen, setIsNarrowScreen] = useState(false);
  const sheetRef = useRef<ComponentRef<'dialog'> | null>(null);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)');
    const update = () => setIsNarrowScreen(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const dialog = sheetRef.current;
    if (!dialog) return;
    if (isMobileSheetOpen && !dialog.open) dialog.showModal();
    if (!isMobileSheetOpen && dialog.open) dialog.close();
  }, [isMobileSheetOpen]);

  // 选集索引越界时给出明确错误
  useEffect(() => {
    if (loading || !videoUrl || !detail?.episodes) return;
    if (
      currentEpisodeIndex < 0 ||
      currentEpisodeIndex >= detail.episodes.length
    ) {
      setError(`选集索引无效，当前共 ${totalEpisodes} 集`);
    }
  }, [currentEpisodeIndex, detail, loading, totalEpisodes, videoUrl]);

  // 当组件卸载时清理定时器、Wake Lock 和播放器资源
  useEffect(() => {
    return () => {
      // 清理定时器
      if (saveIntervalRef.current) {
        clearInterval(saveIntervalRef.current);
      }

      // 释放 Wake Lock
      releaseWakeLock();

      // 销毁播放器实例
      cleanupPlayer();
    };
  }, []);

  if (loading) {
    return (
      <PageLayout activePath='/play'>
        <div className='flex items-center justify-center min-h-screen bg-transparent'>
          <div className='text-center max-w-md mx-auto px-6'>
            {/* 动画影院图标 */}
            <div className='relative mb-8'>
              <div className='relative mx-auto w-24 h-24 bg-linear-to-r from-green-500 to-emerald-600 rounded-2xl shadow-2xl flex items-center justify-center transform hover:scale-105 transition-transform duration-300'>
                <div className='text-white text-4xl'>
                  {loadingStage === 'searching' && '🔍'}
                  {loadingStage === 'preferring' && '⚡'}
                  {loadingStage === 'fetching' && '🎬'}
                  {loadingStage === 'ready' && '✨'}
                </div>
                {/* 旋转光环 */}
                <div className='absolute -inset-2 bg-linear-to-r from-green-500 to-emerald-600 rounded-2xl opacity-20 animate-spin'></div>
              </div>

              {/* 浮动粒子效果 */}
              <div className='absolute top-0 left-0 w-full h-full pointer-events-none'>
                <div className='absolute top-2 left-2 w-2 h-2 bg-green-400 rounded-full animate-bounce'></div>
                <div
                  className='absolute top-4 right-4 w-1.5 h-1.5 bg-emerald-400 rounded-full animate-bounce'
                  style={{ animationDelay: '0.5s' }}
                ></div>
                <div
                  className='absolute bottom-3 left-6 w-1 h-1 bg-lime-400 rounded-full animate-bounce'
                  style={{ animationDelay: '1s' }}
                ></div>
              </div>
            </div>

            {/* 进度指示器 */}
            <div className='mb-6 w-80 mx-auto'>
              <div className='flex justify-center space-x-2 mb-4'>
                <div
                  className={`w-3 h-3 rounded-full transition-all duration-500 ${
                    loadingStage === 'searching' || loadingStage === 'fetching'
                      ? 'bg-green-500 scale-125'
                      : loadingStage === 'preferring' ||
                          loadingStage === 'ready'
                        ? 'bg-green-500'
                        : 'bg-gray-300'
                  }`}
                ></div>
                <div
                  className={`w-3 h-3 rounded-full transition-all duration-500 ${
                    loadingStage === 'preferring'
                      ? 'bg-green-500 scale-125'
                      : loadingStage === 'ready'
                        ? 'bg-green-500'
                        : 'bg-gray-300'
                  }`}
                ></div>
                <div
                  className={`w-3 h-3 rounded-full transition-all duration-500 ${
                    loadingStage === 'ready'
                      ? 'bg-green-500 scale-125'
                      : 'bg-gray-300'
                  }`}
                ></div>
              </div>

              {/* 进度条 */}
              <div className='w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2 overflow-hidden'>
                <div
                  className='h-full bg-linear-to-r from-green-500 to-emerald-600 rounded-full transition-all duration-1000 ease-out'
                  style={{
                    width:
                      loadingStage === 'searching' ||
                      loadingStage === 'fetching'
                        ? '33%'
                        : loadingStage === 'preferring'
                          ? '66%'
                          : '100%',
                  }}
                ></div>
              </div>
            </div>

            {/* 加载消息 */}
            <div className='space-y-2'>
              <p className='text-xl font-semibold text-gray-800 dark:text-gray-200 animate-pulse'>
                {loadingMessage}
              </p>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  if (error) {
    return (
      <PageLayout activePath='/play'>
        <div className='flex items-center justify-center min-h-screen bg-transparent'>
          <div className='text-center max-w-md mx-auto px-6'>
            {/* 错误图标 */}
            <div className='relative mb-8'>
              <div className='relative mx-auto w-24 h-24 bg-linear-to-r from-red-500 to-orange-500 rounded-2xl shadow-2xl flex items-center justify-center transform hover:scale-105 transition-transform duration-300'>
                <div className='text-white text-4xl'>😵</div>
                {/* 脉冲效果 */}
                <div className='absolute -inset-2 bg-linear-to-r from-red-500 to-orange-500 rounded-2xl opacity-20 animate-pulse'></div>
              </div>

              {/* 浮动错误粒子 */}
              <div className='absolute top-0 left-0 w-full h-full pointer-events-none'>
                <div className='absolute top-2 left-2 w-2 h-2 bg-red-400 rounded-full animate-bounce'></div>
                <div
                  className='absolute top-4 right-4 w-1.5 h-1.5 bg-orange-400 rounded-full animate-bounce'
                  style={{ animationDelay: '0.5s' }}
                ></div>
                <div
                  className='absolute bottom-3 left-6 w-1 h-1 bg-yellow-400 rounded-full animate-bounce'
                  style={{ animationDelay: '1s' }}
                ></div>
              </div>
            </div>

            {/* 错误信息 */}
            <div className='space-y-4 mb-8'>
              <h2 className='text-2xl font-bold text-gray-800 dark:text-gray-200'>
                哎呀，出现了一些问题
              </h2>
              <div className='bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4'>
                <p className='text-red-600 dark:text-red-400 font-medium'>
                  {error}
                </p>
              </div>
              <p className='text-sm text-gray-500 dark:text-gray-400'>
                请检查网络连接或尝试刷新页面
              </p>
            </div>

            {/* 操作按钮 */}
            <div className='space-y-3'>
              <button
                onClick={() =>
                  videoTitle
                    ? router.push(`/search?q=${encodeURIComponent(videoTitle)}`)
                    : router.back()
                }
                className='w-full px-6 py-3 bg-linear-to-r from-green-500 to-emerald-600 text-white rounded-xl font-medium hover:from-green-600 hover:to-emerald-700 transform hover:scale-105 transition-all duration-200 shadow-lg hover:shadow-xl'
              >
                {videoTitle ? '🔍 返回搜索' : '← 返回上页'}
              </button>

              <button
                onClick={() => window.location.reload()}
                className='w-full px-6 py-3 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 rounded-xl font-medium hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors duration-200'
              >
                🔄 重新尝试
              </button>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  const playerTitle =
    totalEpisodes > 1
      ? `${videoTitle} · ${
          detail?.episodes_titles?.[currentEpisodeIndex] ||
          `第 ${currentEpisodeIndex + 1} 集`
        }`
      : videoTitle;

  const renderEpisodeSelector = (onPick?: () => void) => (
    <EpisodeSelector
      totalEpisodes={totalEpisodes}
      episodes_titles={detail?.episodes_titles || []}
      value={currentEpisodeIndex + 1}
      onChange={(index) => {
        onPick?.();
        handleEpisodeChange(index);
      }}
      onSourceChange={(source, id, title) => {
        onPick?.();
        return handleSourceChange(source, id, title);
      }}
      currentSource={currentSource}
      currentId={currentId}
      videoTitle={searchTitle || videoTitle}
      availableSources={availableSources}
      sourceSearchLoading={sourceSearchLoading}
      sourceSearchError={sourceSearchError}
      sourceVideoInfoMap={sourceVideoInfoMap}
      sourceTestingKeys={sourceTestingKeys}
      sourceProbeProgress={sourceProbeProgress}
      onManualSpeedTest={handleManualSourceSpeedTest}
    />
  );

  return (
    <PageLayout activePath='/play'>
      <div className='flex flex-col gap-3 py-4 px-5 lg:px-12 2xl:px-20'>
        {/* 第一行：影片标题 */}
        <div className='py-1 flex justify-between items-center gap-2'>
          <h1 className='text-xl font-semibold text-gray-900 dark:text-gray-100 truncate'>
            {videoTitle || '影片标题'}
            {totalEpisodes > 1 && (
              <span className='text-gray-500 dark:text-gray-400 ml-2 text-base font-normal'>
                {`> ${
                  detail?.episodes_titles?.[currentEpisodeIndex] ||
                  `第 ${currentEpisodeIndex + 1} 集`
                }`}
              </span>
            )}
          </h1>

          {/* 移动端跳过设置按钮 */}
          <button
            onClick={() => setIsSkipConfigPanelOpen(true)}
            className={`lg:hidden shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-all duration-200 ${
              skipConfig.enable
                ? 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300 ring-1 ring-purple-500/20'
                : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400 ring-1 ring-gray-500/10'
            }`}
          >
            <svg
              className='w-3.5 h-3.5'
              fill='none'
              stroke='currentColor'
              viewBox='0 0 24 24'
            >
              <path
                strokeLinecap='round'
                strokeLinejoin='round'
                strokeWidth={2}
                d='M13 5l7 7-7 7M5 5l7 7-7 7'
              />
            </svg>
            <span>{skipConfig.enable ? '已跳过' : '跳过'}</span>
            {skipConfig.enable && skipConfig.preset_name && (
              <span className='max-w-24 truncate'>
                · {skipConfig.preset_name}
              </span>
            )}
          </button>
        </div>

        {skipConfig.enable && skipConfig.preset_name && (
          <div className='flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300'>
            <span className='px-2 py-1 rounded-md border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-800'>
              当前预设
            </span>
            <span className='font-medium truncate max-w-40'>
              {skipConfig.preset_name}
            </span>
            {skipConfig.preset_category && (
              <span className='px-2 py-1 rounded-md border border-gray-300 dark:border-gray-600'>
                {skipConfig.preset_category}
              </span>
            )}
            {skipConfig.preset_pinned && (
              <span className='px-2 py-1 rounded-md border border-amber-300 text-amber-700 dark:border-amber-600 dark:text-amber-300'>
                置顶
              </span>
            )}
          </div>
        )}
        {/* 第二行：播放器和选集 */}
        <div className='space-y-2'>
          {/* 折叠控制和跳过设置 - 仅在 lg 及以上屏幕显示 */}
          <div className='hidden lg:flex justify-between items-center'>
            {/* 跳过片头片尾设置按钮 */}
            <button
              onClick={() => setIsSkipConfigPanelOpen(true)}
              className={`group relative flex items-center space-x-2 px-4 py-2 rounded-xl bg-linear-to-r transition-all duration-200 shadow-md hover:shadow-lg transform hover:scale-105 ${
                skipConfig.enable
                  ? 'from-purple-600 via-pink-500 to-indigo-600 text-white'
                  : 'from-gray-100 to-gray-200 dark:from-gray-700 dark:to-gray-800 text-gray-700 dark:text-gray-300'
              }`}
              title='设置跳过片头片尾'
            >
              <svg
                className='w-5 h-5'
                fill='none'
                stroke='currentColor'
                viewBox='0 0 24 24'
              >
                <path
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  strokeWidth={2}
                  d='M13 5l7 7-7 7M5 5l7 7-7 7'
                />
              </svg>
              <span className='text-sm font-medium'>
                {skipConfig.enable
                  ? skipConfig.preset_name
                    ? `${skipConfig.preset_name}`
                    : '跳过已启用'
                  : '跳过设置'}
              </span>
              {skipConfig.enable && (
                <div className='absolute -top-1 -right-1 w-3 h-3 bg-green-400 rounded-full animate-pulse'></div>
              )}
            </button>

            <button
              onClick={() =>
                setIsEpisodeSelectorCollapsed(!isEpisodeSelectorCollapsed)
              }
              className='group relative flex items-center space-x-1.5 px-3 py-1.5 rounded-full bg-white/90 hover:bg-white dark:bg-gray-800/90 dark:hover:bg-gray-800 border border-gray-200/60 dark:border-gray-700/60 shadow-sm hover:shadow-md transition-all duration-200'
              title={
                isEpisodeSelectorCollapsed ? '显示选集面板' : '隐藏选集面板'
              }
            >
              <svg
                className={`w-3.5 h-3.5 text-gray-500 dark:text-gray-400 transition-transform duration-200 ${
                  isEpisodeSelectorCollapsed ? 'rotate-180' : 'rotate-0'
                }`}
                fill='none'
                stroke='currentColor'
                viewBox='0 0 24 24'
              >
                <path
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  strokeWidth='2'
                  d='M9 5l7 7-7 7'
                />
              </svg>
              <span className='text-xs font-medium text-gray-600 dark:text-gray-300'>
                {isEpisodeSelectorCollapsed ? '显示' : '隐藏'}
              </span>

              {/* 精致的状态指示点 */}
              <div
                className={`absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full transition-all duration-200 ${
                  isEpisodeSelectorCollapsed
                    ? 'bg-orange-400 animate-pulse'
                    : 'bg-green-400'
                }`}
              ></div>
            </button>
          </div>

          <div
            className={`grid gap-4 lg:h-125 xl:h-162.5 2xl:h-187.5 transition-all duration-300 ease-in-out ${
              isEpisodeSelectorCollapsed
                ? 'grid-cols-1'
                : 'grid-cols-1 md:grid-cols-4'
            }`}
          >
            {/* 播放器 */}
            <div
              className={`h-full transition-all duration-300 ease-in-out rounded-xl border border-white/0 dark:border-white/30 ${
                isEpisodeSelectorCollapsed ? 'col-span-1' : 'md:col-span-3'
              }`}
            >
              <div className='relative w-full h-75 lg:h-full'>
                {videoUrl ? (
                  <DecoPlayer
                    ref={playerRef}
                    fill
                    className='rounded-xl overflow-hidden shadow-lg'
                    src={videoUrl}
                    title={playerTitle}
                    poster={videoCover}
                    getBlockAd={() => blockAdEnabledRef.current}
                    introEnd={skipConfig.enable ? skipConfig.intro_time : 0}
                    hasNext={currentEpisodeIndex < totalEpisodes - 1}
                    nextTitle={
                      detail?.episodes_titles?.[currentEpisodeIndex + 1] ||
                      `第 ${currentEpisodeIndex + 2} 集`
                    }
                    onNext={handleNextEpisode}
                    danmaku={danmuList}
                    episodes={
                      totalEpisodes > 1
                        ? {
                            total: totalEpisodes,
                            titles: detail?.episodes_titles,
                            current: currentEpisodeIndex,
                            onSelect: handleEpisodeChange,
                          }
                        : undefined
                    }
                    onOpenEpisodes={
                      isNarrowScreen
                        ? () => setIsMobileSheetOpen(true)
                        : undefined
                    }
                    settingItems={playerSettingItems}
                    audioTracks={
                      audioTracks.length >= 2 ? playerAudioTracks : undefined
                    }
                    audioTrackSwitching={isAudioTrackSwitching}
                    onAudioTrackSelect={handlePlayerAudioTrackSelect}
                    cast={playerCast}
                    loadingText={
                      isVideoLoading
                        ? videoLoadingStage === 'sourceChanging'
                          ? '切换播放源...'
                          : '视频加载中...'
                        : null
                    }
                    onSwitchSource={
                      availableSources.length > 1
                        ? () =>
                            autoSwitchToNextVerifiedSourceRef.current(
                              '手动切换播放源',
                            )
                        : undefined
                    }
                    onReady={handlePlayerReady}
                    onLoadedData={handlePlayerLoadedData}
                    onCanPlay={handlePlayerCanPlay}
                    onPlaying={handlePlayerPlaying}
                    onPlay={handlePlayerPlay}
                    onPause={handlePlayerPause}
                    onEnded={handlePlayerEnded}
                    onError={handlePlayerError}
                    onTimeUpdate={handlePlayerTimeUpdate}
                    onRateChange={handlePlayerRateChange}
                    onVolumeChange={handlePlayerVolumeChange}
                    onHlsInstance={handleHlsInstance}
                  />
                ) : (
                  <div className='bg-black w-full h-full rounded-xl' />
                )}

                <div
                  ref={danmuMetaWrapRef}
                  className='absolute top-3 right-3 z-40 flex items-end gap-2'
                >
                  <div className='flex max-w-[80vw] items-center gap-2 rounded-full border border-white/20 bg-black/75 px-3 py-1.5 text-white shadow-lg md:max-w-90'>
                    <div className='min-w-0'>
                      <button
                        ref={danmuMetaToggleRef}
                        type='button'
                        onClick={() => setShowDanmuMeta((prev) => !prev)}
                        className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                          isDanmuError
                            ? 'text-red-200'
                            : isDanmuEmpty
                              ? 'text-amber-200'
                              : 'text-white/90'
                        } transition-colors hover:text-white`}
                        title='查看弹幕加载详情'
                      >
                        <span
                          className={`inline-block h-2 w-2 rounded-full ${
                            isDanmuError
                              ? 'bg-red-400'
                              : isDanmuEmpty
                                ? 'bg-amber-300 animate-pulse'
                                : 'bg-cyan-400'
                          }`}
                        />
                        {danmuLoading && danmuCount === 0
                          ? '弹幕加载中...'
                          : isDanmuError
                            ? '弹幕加载失败'
                            : `弹幕 ${danmuCount} 条`}
                      </button>
                      {!danmuLoading &&
                        (matchInfo || activeManualDanmuOverride) && (
                          <p
                            className='mt-0.5 truncate text-[11px] text-white/70'
                            title={`匹配：${danmuSourceLabel}`}
                          >
                            匹配：{danmuSourceLabel}
                            {danmuMatchLevelLabel && (
                              <span className='ml-1 rounded bg-white/15 px-1.5 py-0.5 text-[10px] text-white/85'>
                                {danmuMatchLevelLabel}
                              </span>
                            )}
                          </p>
                        )}
                    </div>
                    <button
                      type='button'
                      onClick={handleReloadDanmu}
                      disabled={isDanmuBusy}
                      className='inline-flex h-7 w-7 items-center justify-center rounded-full bg-white/10 transition-colors hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-50'
                      title='刷新弹幕'
                      aria-label='刷新弹幕'
                    >
                      {isDanmuBusy ? (
                        <svg
                          className='h-4 w-4 animate-spin'
                          viewBox='0 0 24 24'
                          fill='none'
                          xmlns='http://www.w3.org/2000/svg'
                        >
                          <circle
                            cx='12'
                            cy='12'
                            r='9'
                            stroke='currentColor'
                            strokeWidth='2'
                            strokeOpacity='0.35'
                          />
                          <path
                            d='M21 12a9 9 0 0 0-9-9'
                            stroke='currentColor'
                            strokeWidth='2'
                            strokeLinecap='round'
                          />
                        </svg>
                      ) : (
                        <svg
                          className='h-4 w-4'
                          viewBox='0 0 24 24'
                          fill='none'
                          xmlns='http://www.w3.org/2000/svg'
                        >
                          <path
                            d='M20 11a8 8 0 1 0 2.3 5.7'
                            stroke='currentColor'
                            strokeWidth='2'
                            strokeLinecap='round'
                          />
                          <path
                            d='M20 4v7h-7'
                            stroke='currentColor'
                            strokeWidth='2'
                            strokeLinecap='round'
                            strokeLinejoin='round'
                          />
                        </svg>
                      )}
                    </button>
                    <button
                      type='button'
                      onClick={() => setIsDanmuManualModalOpen(true)}
                      className='inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white/90 transition-colors hover:bg-white/20'
                      title='手动匹配弹幕'
                      aria-label='手动匹配弹幕'
                    >
                      <svg
                        className='h-3.5 w-3.5'
                        viewBox='0 0 24 24'
                        fill='none'
                        xmlns='http://www.w3.org/2000/svg'
                      >
                        <path
                          d='M10.5 18.5A8 8 0 1 1 16 16l4.5 4.5'
                          stroke='currentColor'
                          strokeWidth='2'
                          strokeLinecap='round'
                          strokeLinejoin='round'
                        />
                      </svg>
                      手动
                    </button>
                    {isDanmuManualOverridden && (
                      <button
                        type='button'
                        onClick={handleClearManualDanmuOverride}
                        className='inline-flex items-center gap-1 rounded-full bg-amber-400/20 px-2.5 py-1 text-[11px] font-medium text-amber-100 transition-colors hover:bg-amber-400/30'
                        title='恢复自动匹配'
                        aria-label='恢复自动匹配'
                      >
                        恢复自动
                      </button>
                    )}
                  </div>

                  {showDanmuMeta && (
                    <div className='w-[min(80vw,320px)] rounded-xl border border-white/20 bg-black/85 p-3 text-white shadow-lg'>
                      <div className='mb-2 flex items-center justify-between gap-2'>
                        <p className='text-xs font-medium text-white/90'>
                          弹幕加载详情
                        </p>
                        <button
                          type='button'
                          onClick={() => setShowDanmuMeta(false)}
                          className='inline-flex h-5 w-5 items-center justify-center rounded bg-white/10 text-[11px] text-white/80 transition-colors hover:bg-white/20 hover:text-white'
                          aria-label='关闭弹幕详情'
                          title='关闭'
                        >
                          ×
                        </button>
                      </div>
                      <div className='space-y-1.5 text-[11px] text-white/80'>
                        <p className='flex items-center justify-between gap-3'>
                          <span className='text-white/55'>总条数</span>
                          <span className='font-medium text-white/95'>
                            {danmuCount}
                          </span>
                        </p>
                        <p className='flex items-start justify-between gap-3'>
                          <span className='pt-0.5 text-white/55'>来源</span>
                          <span
                            className='max-w-45 truncate text-right text-white/90'
                            title={danmuSourceLabel}
                          >
                            {danmuSourceLabel}
                          </span>
                        </p>
                        <p className='flex items-center justify-between gap-3'>
                          <span className='text-white/55'>匹配模式</span>
                          <span className='text-white/90'>
                            {danmuMatchModeText}
                          </span>
                        </p>
                        <p className='flex items-center justify-between gap-3'>
                          <span className='text-white/55'>匹配级别</span>
                          <span className='text-white/90'>
                            {danmuMatchLevelLabel || '未标注'}
                          </span>
                        </p>
                        <p className='flex items-center justify-between gap-3'>
                          <span className='text-white/55'>数据来源</span>
                          <span className='text-right text-white/90'>
                            {danmuLoadSourceText}
                          </span>
                        </p>
                        {danmuError && (
                          <p className='rounded bg-red-400/15 px-2 py-1.5 text-red-100'>
                            {danmuError.message}
                          </p>
                        )}
                        <p className='flex items-center justify-between gap-3'>
                          <span className='text-white/55'>最近加载</span>
                          <span className='text-right text-white/90'>
                            {danmuLoadedAtText}
                          </span>
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* 手机上的选集、换源入口 */}
              <button
                type='button'
                onClick={() => setIsMobileSheetOpen(true)}
                className='md:hidden mt-3 flex w-full items-center justify-between rounded-xl border border-gray-200/60 bg-white/80 px-4 py-3 text-sm font-medium text-gray-800 shadow-sm dark:border-gray-700/60 dark:bg-gray-800/80 dark:text-gray-100'
              >
                <span>选集 · 换源</span>
                <span className='text-gray-500 dark:text-gray-400'>
                  {totalEpisodes > 1
                    ? `${currentEpisodeIndex + 1} / ${totalEpisodes}`
                    : detail?.source_name || ''}
                </span>
              </button>
            </div>

            {/* 选集和换源 - 在桌面端显示，在 lg 及以上可折叠 */}
            <div
              className={`hidden md:block h-75 lg:h-full md:overflow-hidden transition-all duration-300 ease-in-out ${
                isEpisodeSelectorCollapsed
                  ? 'md:col-span-1 lg:hidden lg:opacity-0 lg:scale-95'
                  : 'md:col-span-1 lg:opacity-100 lg:scale-100'
              }`}
            >
              {renderEpisodeSelector()}
            </div>
          </div>
        </div>

        {/* 详情展示 */}
        <div className='grid grid-cols-1 md:grid-cols-4 gap-4'>
          {/* 文字区 */}
          <div className='md:col-span-3'>
            <div className='p-6 flex flex-col min-h-0'>
              {/* 标题 */}
              <h1 className='text-3xl font-bold mb-2 tracking-wide flex items-center shrink-0 text-center md:text-left w-full text-slate-900 dark:text-gray-100'>
                {videoTitle || '影片标题'}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggleFavorite();
                  }}
                  className='ml-3 shrink-0 hover:opacity-80 transition-opacity'
                >
                  <FavoriteIcon filled={favorited} />
                </button>
              </h1>

              {/* 关键信息行 */}
              <div className='flex flex-wrap items-center gap-3 text-base mb-4 shrink-0 text-slate-700 dark:text-gray-300'>
                {detail?.class && (
                  <span className='text-green-600 dark:text-green-400 font-semibold'>
                    {detail.class}
                  </span>
                )}
                {(detail?.year || videoYear) && (
                  <span className='text-gray-600 dark:text-gray-400'>
                    {detail?.year || videoYear}
                  </span>
                )}
                {detail?.source_name && (
                  <span className='border border-gray-400 dark:border-gray-500 px-2 py-px rounded text-gray-700 dark:text-gray-300'>
                    {detail.source_name}
                  </span>
                )}
                {detail?.type_name && (
                  <span className='text-gray-600 dark:text-gray-400'>
                    {detail.type_name}
                  </span>
                )}
              </div>
              <div className='mb-4 flex flex-wrap items-center gap-2'>
                <button
                  type='button'
                  onClick={handleDownloadCurrentEpisode}
                  className='inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/40 bg-emerald-500/10 px-3 py-1.5 text-sm text-emerald-600 transition hover:bg-emerald-500/20 dark:text-emerald-300'
                >
                  <Download className='h-4 w-4' />
                  下载当前集
                </button>
                <button
                  type='button'
                  onClick={handleFfmpegDownloadCurrentEpisode}
                  className='inline-flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/10 px-3 py-1.5 text-sm text-amber-600 transition hover:bg-amber-500/20 dark:text-amber-300'
                >
                  <Download className='h-4 w-4' />
                  FFmpeg 转存下载
                </button>
                <button
                  type='button'
                  onClick={openManager}
                  className='inline-flex items-center gap-1.5 rounded-lg border border-gray-300/70 bg-white/40 px-3 py-1.5 text-sm text-slate-700 transition hover:bg-white/70 dark:border-gray-600 dark:bg-gray-800/40 dark:text-gray-200 dark:hover:bg-gray-700/60'
                >
                  打开下载管理
                </button>
                <button
                  type='button'
                  onClick={handleToggleBangumiSubscription}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm transition ${
                    bangumiSubscribed
                      ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-700 hover:bg-cyan-500/25 dark:text-cyan-200'
                      : 'border-sky-400/40 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 dark:text-sky-200'
                  }`}
                >
                  <Bell className='h-4 w-4' />
                  {bangumiSubscribed ? '取消追番缓存' : '追番缓存'}
                </button>
                <button
                  type='button'
                  onClick={openBangumiManager}
                  className='inline-flex items-center gap-1.5 rounded-lg border border-cyan-300/50 bg-cyan-500/10 px-3 py-1.5 text-sm text-cyan-700 transition hover:bg-cyan-500/20 dark:border-cyan-500/40 dark:text-cyan-200'
                >
                  追番管理
                </button>
              </div>
              {/* 剧情简介 */}
              {detail?.desc && (
                <div
                  className='mt-0 text-base leading-relaxed text-slate-700 dark:text-gray-300 overflow-y-auto pr-2 flex-1 min-h-0 scrollbar-hide'
                  style={{ whiteSpace: 'pre-line' }}
                >
                  {detail.desc}
                </div>
              )}
            </div>
          </div>

          {/* 封面展示 */}
          <div className='hidden md:block md:col-span-1 md:order-first'>
            <div className='pl-0 py-4 pr-6'>
              <div className='relative bg-gray-300 dark:bg-gray-700 aspect-2/3 flex items-center justify-center rounded-xl overflow-hidden'>
                {videoCover ? (
                  <>
                    <ExternalImage
                      src={videoCover}
                      alt={videoTitle}
                      fill
                      className='object-cover'
                      sizes='(max-width: 768px) 100vw, 280px'
                    />

                    {/* 豆瓣链接按钮 */}
                    {videoDoubanId !== 0 && (
                      <a
                        href={`https://movie.douban.com/subject/${videoDoubanId.toString()}`}
                        target='_blank'
                        rel='noopener noreferrer'
                        className='absolute top-3 left-3'
                      >
                        <div className='bg-green-500 text-white text-xs font-bold w-8 h-8 rounded-full flex items-center justify-center shadow-md hover:bg-green-600 hover:scale-[1.1] transition-all duration-300 ease-out'>
                          <svg
                            width='16'
                            height='16'
                            viewBox='0 0 24 24'
                            fill='none'
                            stroke='currentColor'
                            strokeWidth='2'
                            strokeLinecap='round'
                            strokeLinejoin='round'
                          >
                            <path d='M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71'></path>
                            <path d='M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'></path>
                          </svg>
                        </div>
                      </a>
                    )}
                  </>
                ) : (
                  <span className='text-gray-600 dark:text-gray-400'>
                    封面图片
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 豆瓣富媒体信息区域 */}
        <DoubanInfoSection
          doubanId={videoDoubanId}
          tmdbId={videoTmdbId}
          title={videoTitle}
          year={videoYear}
          fallbackOverview={detail?.desc}
        />

        {isDanmuManualModalOpen && (
          <DanmuManualMatchModal
            isOpen={isDanmuManualModalOpen}
            defaultKeyword={videoTitle}
            currentEpisode={currentEpisodeIndex + 1}
            onClose={() => setIsDanmuManualModalOpen(false)}
            onApply={handleApplyManualDanmuSelection}
          />
        )}
      </div>

      <dialog
        ref={sheetRef}
        onClose={() => setIsMobileSheetOpen(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) setIsMobileSheetOpen(false);
        }}
        className='fixed inset-x-0 bottom-0 top-auto m-0 h-[75dvh] max-h-none w-full max-w-none overflow-hidden rounded-t-2xl bg-white p-0 text-gray-900 backdrop:bg-black/60 dark:bg-gray-900 dark:text-gray-100 md:hidden'
      >
        {isMobileSheetOpen && (
          <div className='flex h-full flex-col'>
            <div className='flex items-center justify-between px-4 py-3'>
              <span className='text-sm font-semibold'>选集 · 换源</span>
              <button
                type='button'
                onClick={() => setIsMobileSheetOpen(false)}
                className='rounded-full bg-gray-100 px-3 py-1 text-xs dark:bg-gray-800'
              >
                关闭
              </button>
            </div>
            <div className='min-h-0 flex-1 px-3 pb-3'>
              {renderEpisodeSelector(() => setIsMobileSheetOpen(false))}
            </div>
          </div>
        )}
      </dialog>

      {/* 跳过片头片尾设置面板 */}
      {isSkipConfigPanelOpen && (
        <SkipConfigPanel
          isOpen={isSkipConfigPanelOpen}
          onClose={() => setIsSkipConfigPanelOpen(false)}
          config={skipConfig}
          onChange={handleSkipConfigChange}
          videoDuration={playerRef.current?.duration || 0}
          currentTime={playerRef.current?.currentTime || 0}
          videoTitle={videoTitle}
          videoTypeName={detail?.type_name || ''}
        />
      )}

      {/* Toast 通知 */}
      {toast.show && (
        <Toast
          message={toast.message}
          type={toast.type}
          duration={3000}
          onClose={() => setToast({ show: false, message: '', type: 'info' })}
        />
      )}
    </PageLayout>
  );
}

// 豆瓣富媒体信息区域组件
const LegacyDoubanInfoSection = ({
  doubanId: initialDoubanId,
  tmdbId: initialTmdbId,
  title,
  year,
  fallbackOverview,
}: {
  doubanId: number;
  tmdbId: number;
  title: string;
  year: string;
  fallbackOverview?: string;
}) => {
  const [resolvedDoubanId, setResolvedDoubanId] = useState(initialDoubanId);
  const [isSearching, setIsSearching] = useState(false);
  const [resolvedTmdbId, setResolvedTmdbId] = useState(initialTmdbId);
  const [tmdbType, setTmdbType] = useState<'movie' | 'tv'>('movie');
  const [tmdbEnabled, setTmdbEnabled] = useState(false);
  const [tmdbLoading, setTmdbLoading] = useState(false);
  const [tmdbDetail, setTmdbDetail] = useState<{
    overview?: string;
    genres?: string[];
    countries?: string[];
    year?: string;
    durations?: string[];
  } | null>(null);

  useEffect(() => {
    const normalizedTitle = title.toLowerCase().trim();
    const doubanIdCacheKey = generateCacheKey('douban-resolved-id', {
      title: normalizedTitle,
      year: year || '',
    });

    if (initialDoubanId > 0 || !title) {
      setResolvedDoubanId(initialDoubanId);
      if (initialDoubanId > 0 && normalizedTitle) {
        globalCache.set(doubanIdCacheKey, initialDoubanId, 7 * 24 * 60 * 60);
      }
      return;
    }

    const cachedDoubanId = globalCache.get<number>(doubanIdCacheKey);
    if (cachedDoubanId && cachedDoubanId > 0) {
      console.log('[DoubanInfoSection] 命中豆瓣 ID 本地缓存:', cachedDoubanId);
      setResolvedDoubanId(cachedDoubanId);
      return;
    }

    const searchDoubanId = async () => {
      setIsSearching(true);
      try {
        const searchQuery = encodeURIComponent(title);
        const response = await fetch(
          `/api/douban/proxy?path=movie/search&q=${searchQuery}&count=5`,
        );

        if (!response.ok) {
          console.warn('[DoubanInfoSection] 豆瓣搜索失败:', response.status);
          return;
        }

        const data = await response.json();
        if (data.subjects && data.subjects.length > 0) {
          const matchedSubject =
            data.subjects.find(
              (subject: { title: string; year?: string; id?: string }) => {
                const subjectTitle = subject.title?.toLowerCase().trim();
                const titleMatch =
                  subjectTitle === normalizedTitle ||
                  subjectTitle?.includes(normalizedTitle) ||
                  normalizedTitle.includes(subjectTitle || '');
                const yearMatch = !year || subject.year === year;
                return titleMatch && yearMatch;
              },
            ) || data.subjects[0];

          if (matchedSubject?.id) {
            const foundId = parseInt(matchedSubject.id, 10);
            console.log(
              '[DoubanInfoSection] 搜索找到豆瓣 ID:',
              foundId,
              '标题:',
              matchedSubject.title,
            );
            setResolvedDoubanId(foundId);
            globalCache.set(doubanIdCacheKey, foundId, 7 * 24 * 60 * 60);
          }
        } else {
          console.warn('[DoubanInfoSection] 豆瓣搜索无结果:', title);
        }
      } catch (error) {
        console.error('[DoubanInfoSection] 豆瓣搜索出错:', error);
      } finally {
        setIsSearching(false);
      }
    };

    searchDoubanId();
  }, [initialDoubanId, title, year]);

  useEffect(() => {
    const normalizedTitle = title.toLowerCase().trim();
    const tmdbIdCacheKey = generateCacheKey('tmdb-resolved-id', {
      title: normalizedTitle,
      year: year || '',
    });

    if (!title) {
      setResolvedTmdbId(initialTmdbId > 0 ? initialTmdbId : 0);
      return;
    }

    if (initialTmdbId > 0) {
      setResolvedTmdbId(initialTmdbId);
      globalCache.set(
        tmdbIdCacheKey,
        { id: initialTmdbId, type: tmdbType },
        7 * 24 * 60 * 60,
      );
      return;
    }

    const cached = globalCache.get<{ id: number; type: 'movie' | 'tv' }>(
      tmdbIdCacheKey,
    );
    if (cached?.id) {
      setResolvedTmdbId(cached.id);
      setTmdbType(cached.type);
      setTmdbEnabled(true);
      return;
    }

    const searchTmdb = async () => {
      try {
        const query = encodeURIComponent(title);
        const response = await fetch(
          `/api/tmdb?action=search&type=multi&query=${query}`,
        );

        if (!response.ok) {
          if (response.status === 400) {
            setTmdbEnabled(false);
            return;
          }
          return;
        }

        setTmdbEnabled(true);
        const payload = (await response.json()) as {
          results?: Array<{
            id: number;
            media_type?: 'movie' | 'tv' | 'person';
            title?: string;
            name?: string;
            release_date?: string;
            first_air_date?: string;
          }>;
        };

        const list = (payload.results || []).filter(
          (item) => item.media_type === 'movie' || item.media_type === 'tv',
        ) as Array<{
          id: number;
          media_type: 'movie' | 'tv';
          title?: string;
          name?: string;
          release_date?: string;
          first_air_date?: string;
        }>;

        if (list.length === 0) {
          return;
        }

        const target =
          list.find((item) => {
            const itemTitle = (item.title || item.name || '')
              .toLowerCase()
              .trim();
            const itemYear = (
              item.release_date ||
              item.first_air_date ||
              ''
            ).slice(0, 4);
            const titleMatched =
              itemTitle === normalizedTitle ||
              itemTitle.includes(normalizedTitle) ||
              normalizedTitle.includes(itemTitle);
            const yearMatched = !year || !itemYear || itemYear === year;
            return titleMatched && yearMatched;
          }) || list[0];

        setResolvedTmdbId(target.id);
        setTmdbType(target.media_type);
        globalCache.set(
          tmdbIdCacheKey,
          { id: target.id, type: target.media_type },
          7 * 24 * 60 * 60,
        );
      } catch {
        // TMDB 查询失败时静默回退
      }
    };

    searchTmdb();
  }, [initialTmdbId, title, year, tmdbType]);

  useEffect(() => {
    if (!resolvedTmdbId || resolvedTmdbId <= 0) {
      setTmdbDetail(null);
      return;
    }

    const fetchTmdbDetail = async () => {
      setTmdbLoading(true);
      try {
        const response = await fetch(
          `/api/tmdb?action=detail&type=${tmdbType}&id=${resolvedTmdbId}`,
        );
        if (!response.ok) {
          setTmdbDetail(null);
          return;
        }

        const data = (await response.json()) as {
          overview?: string;
          genres?: Array<{ name: string }>;
          production_countries?: Array<{ name: string }>;
          release_date?: string;
          first_air_date?: string;
          runtime?: number;
          number_of_seasons?: number;
          number_of_episodes?: number;
        };

        const durations: string[] = [];
        if (typeof data.runtime === 'number' && data.runtime > 0) {
          durations.push(`${data.runtime} 分钟`);
        }
        if (
          typeof data.number_of_seasons === 'number' &&
          data.number_of_seasons > 0
        ) {
          durations.push(`${data.number_of_seasons} 季`);
        }
        if (
          typeof data.number_of_episodes === 'number' &&
          data.number_of_episodes > 0
        ) {
          durations.push(`${data.number_of_episodes} 集`);
        }

        setTmdbDetail({
          overview: data.overview,
          genres: (data.genres || []).map((item) => item.name).filter(Boolean),
          countries: (data.production_countries || [])
            .map((item) => item.name)
            .filter(Boolean),
          year:
            (data.release_date || data.first_air_date || '').slice(0, 4) ||
            undefined,
          durations,
        });
      } finally {
        setTmdbLoading(false);
      }
    };

    fetchTmdbDetail();
  }, [resolvedTmdbId, tmdbType]);

  const {
    detail: doubanDetail,
    comments,
    recommends,
    detailLoading,
    commentsLoading,
    recommendsLoading,
    commentsTotal,
  } = useDoubanInfo(resolvedDoubanId > 0 ? resolvedDoubanId : null);

  const mergedDetail = useMemo(() => {
    if (doubanDetail) {
      return doubanDetail;
    }

    if (!tmdbDetail) {
      return null;
    }

    return {
      id: String(resolvedTmdbId || ''),
      title,
      year: tmdbDetail.year || year,
      summary: fallbackOverview || tmdbDetail.overview || '',
      genres: tmdbDetail.genres,
      countries: tmdbDetail.countries,
      durations: tmdbDetail.durations,
      directors: [],
      casts: [],
    };
  }, [doubanDetail, fallbackOverview, resolvedTmdbId, title, tmdbDetail, year]);

  if (
    !mergedDetail &&
    !tmdbLoading &&
    (!resolvedDoubanId || resolvedDoubanId === 0) &&
    !isSearching
  ) {
    if (!title) return null;
    return null;
  }

  return (
    <div className='mt-8 space-y-8 pb-8'>
      <MovieMetaInfo
        detail={mergedDetail}
        loading={detailLoading || tmdbLoading}
        showCast={true}
        showSummary={true}
        showTags={true}
        primarySummaryLabel='豆瓣简介'
        secondarySummary={tmdbDetail?.overview || fallbackOverview}
        secondarySummaryLabel='TMDB 简介'
      />

      {resolvedDoubanId > 0 && (
        <>
          <MovieRecommends
            recommends={recommends}
            loading={recommendsLoading}
            maxDisplay={10}
          />

          <MovieReviews
            comments={comments}
            loading={commentsLoading}
            total={commentsTotal}
            doubanId={resolvedDoubanId}
            maxDisplay={6}
          />
        </>
      )}

      {tmdbEnabled && resolvedTmdbId > 0 && (
        <p className='text-xs text-gray-500 dark:text-gray-400'>
          已启用 TMDB 智能补全
        </p>
      )}
    </div>
  );
};
void LegacyDoubanInfoSection;

function normalizeMetadataTitle(value: string): string {
  return value
    .replace(/[：:]/g, ' ')
    .replace(/[（）()【】[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractMetadataYear(value?: string): string {
  const match = (value || '').match(/\b(19|20)\d{2}\b/);
  return match ? match[0] : '';
}

function isMetadataTitleMatch(source: string, target: string): boolean {
  if (!source || !target) {
    return false;
  }

  return (
    source === target || source.includes(target) || target.includes(source)
  );
}

interface TmdbSupplementDetail {
  title: string;
  originalTitle?: string;
  overview?: string;
  tagline?: string;
  rating?: number;
  releaseDate?: string;
  status?: string;
  genres: string[];
  countries: string[];
  languages: string[];
  year?: string;
  durations: string[];
  seasons?: number;
  episodes?: number;
  directors: DoubanCelebrity[];
  casts: DoubanCelebrity[];
}

function buildTmdbImageProxyUrl(
  path?: string | null,
  size = 'w185',
): string | undefined {
  if (!path) {
    return undefined;
  }

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const rawUrl = `https://image.tmdb.org/t/p/${size}${normalizedPath}`;
  return `/api/image-proxy?url=${encodeURIComponent(rawUrl)}`;
}

function mapTmdbCelebrity(
  id: number,
  name: string,
  profilePath?: string | null,
  roles?: string[],
): DoubanCelebrity {
  return {
    id: String(id),
    name,
    avatars: profilePath
      ? {
          small: buildTmdbImageProxyUrl(profilePath, 'w92') || '',
          medium: buildTmdbImageProxyUrl(profilePath, 'w185') || '',
          large: buildTmdbImageProxyUrl(profilePath, 'w300') || '',
        }
      : undefined,
    roles,
  };
}

function TmdbSupplementPanel({
  detail,
  loading,
}: {
  detail: TmdbSupplementDetail | null;
  loading: boolean;
}) {
  if (!detail && !loading) {
    return null;
  }

  const metaItems = detail
    ? [
        { label: 'TMDB 标题', value: detail.title || '' },
        {
          label: 'TMDB 评分',
          value: detail.rating ? detail.rating.toFixed(1) : '',
        },
        { label: '上映 / 首播', value: detail.releaseDate || '' },
        { label: '状态', value: detail.status || '' },
        { label: '原始标题', value: detail.originalTitle || '' },
        { label: '语言', value: detail.languages.join(' / ') },
        { label: '国家 / 地区', value: detail.countries.join(' / ') },
        { label: '时长 / 规模', value: detail.durations.join(' / ') },
        { label: '类型', value: detail.genres.join(' / ') },
      ].filter((item) => item.value)
    : [];

  return (
    <section className='rounded-2xl border border-white/10 bg-gray-50/95 p-4 shadow-sm dark:bg-gray-900/70 sm:p-5'>
      <div className='flex items-center justify-between gap-3'>
        <div>
          <h3 className='text-base font-semibold text-gray-900 dark:text-gray-100'>
            TMDB 补充信息
          </h3>
          <p className='mt-1 text-sm text-gray-500 dark:text-gray-400'>
            显示来自 TMDB
            的补充简介与更完整的国际元数据，适合欧美、日韩、动漫和私人影库内容。
          </p>
        </div>
        {loading ? (
          <span className='inline-flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400'>
            <LoaderCircle className='h-4 w-4 animate-spin' />
            正在读取 TMDB 详情...
          </span>
        ) : null}
      </div>

      {detail ? (
        <div className='mt-4 space-y-4'>
          {detail.tagline ? (
            <div className='rounded-xl border border-sky-200/60 bg-sky-50/80 px-4 py-3 text-sm text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-100'>
              {detail.tagline}
            </div>
          ) : null}

          {metaItems.length > 0 ? (
            <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
              {metaItems.map((item) => (
                <div
                  key={item.label}
                  className='rounded-xl border border-gray-200/80 bg-white/80 px-4 py-3 dark:border-gray-800 dark:bg-gray-950/40'
                >
                  <div className='text-xs text-gray-500 dark:text-gray-400'>
                    {item.label}
                  </div>
                  <div className='mt-1 text-sm font-medium text-gray-900 dark:text-gray-100'>
                    {item.value}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {detail.directors.length > 0 || detail.casts.length > 0 ? (
            <div className='rounded-xl border border-gray-200/80 bg-white/80 px-4 py-4 dark:border-gray-800 dark:bg-gray-950/40'>
              {detail.directors.length > 0 ? (
                <div>
                  <div className='text-sm font-medium text-gray-900 dark:text-gray-100'>
                    TMDB 导演
                  </div>
                  <div className='mt-2 flex flex-wrap gap-2'>
                    {detail.directors.map((person) => (
                      <span
                        key={`director-${person.id}`}
                        className='inline-flex items-center rounded-full border border-gray-200 bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300'
                      >
                        {person.name}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {detail.casts.length > 0 ? (
                <div className={detail.directors.length > 0 ? 'mt-4' : ''}>
                  <div className='text-sm font-medium text-gray-900 dark:text-gray-100'>
                    TMDB 主演
                  </div>
                  <div className='mt-2 flex flex-wrap gap-2'>
                    {detail.casts.slice(0, 10).map((person) => (
                      <span
                        key={`cast-${person.id}`}
                        className='inline-flex items-center rounded-full border border-gray-200 bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300'
                      >
                        {person.name}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {detail.overview ? (
            <div className='rounded-xl border border-gray-200/80 bg-white/80 px-4 py-4 dark:border-gray-800 dark:bg-gray-950/40'>
              <div className='mb-2 text-sm font-medium text-gray-900 dark:text-gray-100'>
                TMDB 版影片介绍
              </div>
              <p className='whitespace-pre-wrap text-sm leading-7 text-gray-600 dark:text-gray-300'>
                {detail.overview}
              </p>
            </div>
          ) : null}
        </div>
      ) : loading ? (
        <div className='mt-4 rounded-xl border border-dashed border-gray-300 bg-white/60 px-4 py-6 text-sm text-gray-500 dark:border-gray-700 dark:bg-gray-950/40 dark:text-gray-400'>
          正在拉取 TMDB 元数据...
        </div>
      ) : null}
    </section>
  );
}

const DoubanInfoSection = ({
  doubanId: initialDoubanId,
  tmdbId: initialTmdbId,
  title,
  year,
  fallbackOverview,
}: {
  doubanId: number;
  tmdbId: number;
  title: string;
  year: string;
  fallbackOverview?: string;
}) => {
  const normalizedTitle = useMemo(() => normalizeMetadataTitle(title), [title]);
  const normalizedYear = useMemo(() => extractMetadataYear(year), [year]);
  const fallbackSummary = (fallbackOverview || '').trim();

  const [resolvedDoubanId, setResolvedDoubanId] = useState(initialDoubanId);
  const [, setIsSearching] = useState(false);
  const [resolvedTmdbId, setResolvedTmdbId] = useState(initialTmdbId);
  const [tmdbType, setTmdbType] = useState<'movie' | 'tv'>('movie');
  const [tmdbEnabled, setTmdbEnabled] = useState(false);
  const [tmdbLoading, setTmdbLoading] = useState(false);
  const [tmdbDetail, setTmdbDetail] = useState<TmdbSupplementDetail | null>(
    null,
  );

  useEffect(() => {
    const doubanIdCacheKey = generateCacheKey('douban-resolved-id', {
      title: normalizedTitle,
      year: normalizedYear,
    });

    if (initialDoubanId > 0 || !normalizedTitle) {
      setResolvedDoubanId(initialDoubanId);
      if (initialDoubanId > 0 && normalizedTitle) {
        globalCache.set(doubanIdCacheKey, initialDoubanId, 7 * 24 * 60 * 60);
      }
      return;
    }

    const cachedDoubanId = globalCache.get<number>(doubanIdCacheKey);
    if (cachedDoubanId && cachedDoubanId > 0) {
      setResolvedDoubanId(cachedDoubanId);
      return;
    }

    const searchDoubanId = async () => {
      setIsSearching(true);
      try {
        const response = await fetch(
          `/api/douban/proxy?path=movie/search&q=${encodeURIComponent(title.trim())}&count=5`,
        );
        if (!response.ok) {
          return;
        }

        const data = (await response.json()) as {
          subjects?: Array<{ title: string; year?: string; id?: string }>;
        };
        const subjects = data.subjects || [];
        const matchedSubject =
          subjects.find((subject) => {
            const subjectTitle = normalizeMetadataTitle(subject.title);
            const subjectYear = extractMetadataYear(subject.year);
            const titleMatch = isMetadataTitleMatch(
              subjectTitle,
              normalizedTitle,
            );
            const yearMatch =
              !normalizedYear || !subjectYear || subjectYear === normalizedYear;
            return titleMatch && yearMatch;
          }) || subjects[0];

        if (matchedSubject?.id) {
          const foundId = parseInt(matchedSubject.id, 10);
          if (Number.isFinite(foundId) && foundId > 0) {
            setResolvedDoubanId(foundId);
            globalCache.set(doubanIdCacheKey, foundId, 7 * 24 * 60 * 60);
          }
        }
      } catch {
        // 豆瓣搜索失败时静默降级。
      } finally {
        setIsSearching(false);
      }
    };

    void searchDoubanId();
  }, [initialDoubanId, normalizedTitle, normalizedYear, title]);

  useEffect(() => {
    const tmdbIdCacheKey = generateCacheKey('tmdb-resolved-id', {
      title: normalizedTitle,
      year: normalizedYear,
    });

    if (!normalizedTitle) {
      setResolvedTmdbId(initialTmdbId > 0 ? initialTmdbId : 0);
      return;
    }

    if (initialTmdbId > 0) {
      setResolvedTmdbId(initialTmdbId);
      setTmdbEnabled(true);
      globalCache.set(
        tmdbIdCacheKey,
        { id: initialTmdbId, type: tmdbType },
        7 * 24 * 60 * 60,
      );
      return;
    }

    const cached = globalCache.get<{ id: number; type: 'movie' | 'tv' }>(
      tmdbIdCacheKey,
    );
    if (cached?.id) {
      setResolvedTmdbId(cached.id);
      setTmdbType(cached.type);
      setTmdbEnabled(true);
      return;
    }

    const searchTmdb = async () => {
      try {
        const response = await fetch(
          `/api/tmdb?action=search&type=multi&query=${encodeURIComponent(title.trim())}`,
        );

        if (!response.ok) {
          if (response.status === 400) {
            setTmdbEnabled(false);
          }
          return;
        }

        setTmdbEnabled(true);
        const payload = (await response.json()) as {
          results?: Array<{
            id: number;
            media_type?: 'movie' | 'tv' | 'person';
            title?: string;
            name?: string;
            release_date?: string;
            first_air_date?: string;
          }>;
        };

        const list = (payload.results || []).filter(
          (item) => item.media_type === 'movie' || item.media_type === 'tv',
        ) as Array<{
          id: number;
          media_type: 'movie' | 'tv';
          title?: string;
          name?: string;
          release_date?: string;
          first_air_date?: string;
        }>;

        if (list.length === 0) {
          return;
        }

        const target =
          list.find((item) => {
            const itemTitle = normalizeMetadataTitle(
              item.title || item.name || '',
            );
            const itemYear = extractMetadataYear(
              item.release_date || item.first_air_date,
            );
            const titleMatch = isMetadataTitleMatch(itemTitle, normalizedTitle);
            const yearMatch =
              !normalizedYear || !itemYear || itemYear === normalizedYear;
            return titleMatch && yearMatch;
          }) || list[0];

        setResolvedTmdbId(target.id);
        setTmdbType(target.media_type);
        globalCache.set(
          tmdbIdCacheKey,
          { id: target.id, type: target.media_type },
          7 * 24 * 60 * 60,
        );
      } catch {
        // TMDB 搜索失败时静默降级。
      }
    };

    void searchTmdb();
  }, [initialTmdbId, normalizedTitle, normalizedYear, title, tmdbType]);

  useEffect(() => {
    if (!tmdbEnabled || !resolvedTmdbId || resolvedTmdbId <= 0) {
      setTmdbDetail(null);
      return;
    }

    let cancelled = false;

    const fetchTmdbDetail = async () => {
      setTmdbLoading(true);
      try {
        const [detailResponse, creditsResponse] = await Promise.all([
          fetch(
            `/api/tmdb?action=detail&type=${tmdbType}&id=${resolvedTmdbId}`,
          ),
          fetch(
            `/api/tmdb?action=credits&type=${tmdbType}&id=${resolvedTmdbId}`,
          ),
        ]);

        if (!detailResponse.ok) {
          if (!cancelled) {
            setTmdbDetail(null);
          }
          return;
        }

        const data = (await detailResponse.json()) as {
          title?: string;
          name?: string;
          original_title?: string;
          original_name?: string;
          overview?: string;
          tagline?: string;
          vote_average?: number;
          genres?: Array<{ name: string }>;
          production_countries?: Array<{ name: string }>;
          spoken_languages?: Array<{ name: string }>;
          release_date?: string;
          first_air_date?: string;
          runtime?: number;
          episode_run_time?: number[];
          number_of_seasons?: number;
          number_of_episodes?: number;
          status?: string;
        };
        const credits = creditsResponse.ok
          ? ((await creditsResponse.json()) as {
              cast?: Array<{
                id: number;
                name?: string;
                character?: string;
                profile_path?: string | null;
              }>;
              crew?: Array<{
                id: number;
                name?: string;
                job?: string;
                department?: string;
                profile_path?: string | null;
              }>;
            })
          : null;

        const durations: string[] = [];
        if (typeof data.runtime === 'number' && data.runtime > 0) {
          durations.push(`${data.runtime} 分钟`);
        }
        if (
          Array.isArray(data.episode_run_time) &&
          data.episode_run_time.length > 0
        ) {
          durations.push(
            ...data.episode_run_time
              .filter((item) => typeof item === 'number' && item > 0)
              .map((item) => `${item} 分钟 / 集`),
          );
        }
        if (
          typeof data.number_of_seasons === 'number' &&
          data.number_of_seasons > 0
        ) {
          durations.push(`${data.number_of_seasons} 季`);
        }
        if (
          typeof data.number_of_episodes === 'number' &&
          data.number_of_episodes > 0
        ) {
          durations.push(`${data.number_of_episodes} 集`);
        }

        const directors =
          credits?.crew
            ?.filter(
              (item) =>
                Boolean(item.name) &&
                (item.job === 'Director' ||
                  item.job === 'Series Director' ||
                  item.department === 'Directing'),
            )
            .slice(0, 8)
            .map((item) =>
              mapTmdbCelebrity(
                item.id,
                item.name || '',
                item.profile_path,
                item.job ? [item.job] : ['导演'],
              ),
            ) || [];
        const casts =
          credits?.cast
            ?.filter((item) => Boolean(item.name))
            .slice(0, 16)
            .map((item) =>
              mapTmdbCelebrity(
                item.id,
                item.name || '',
                item.profile_path,
                item.character ? [item.character] : ['演员'],
              ),
            ) || [];

        if (cancelled) {
          return;
        }

        setTmdbDetail({
          title: data.title || data.name || title,
          originalTitle:
            data.original_title?.trim() || data.original_name?.trim() || '',
          overview: data.overview?.trim() || '',
          tagline: data.tagline?.trim() || '',
          rating:
            typeof data.vote_average === 'number' && data.vote_average > 0
              ? data.vote_average
              : undefined,
          releaseDate: data.release_date || data.first_air_date || '',
          status: data.status?.trim() || '',
          genres: (data.genres || []).map((item) => item.name).filter(Boolean),
          countries: (data.production_countries || [])
            .map((item) => item.name)
            .filter(Boolean),
          languages: (data.spoken_languages || [])
            .map((item) => item.name)
            .filter(Boolean),
          year: extractMetadataYear(data.release_date || data.first_air_date),
          durations: Array.from(new Set(durations)),
          seasons: data.number_of_seasons,
          episodes: data.number_of_episodes,
          directors,
          casts,
        });
      } catch {
        if (!cancelled) {
          setTmdbDetail(null);
        }
      } finally {
        if (!cancelled) {
          setTmdbLoading(false);
        }
      }
    };

    void fetchTmdbDetail();
    return () => {
      cancelled = true;
    };
  }, [resolvedTmdbId, title, tmdbEnabled, tmdbType]);

  const {
    detail: doubanDetail,
    comments,
    recommends,
    detailLoading,
    commentsLoading,
    recommendsLoading,
    commentsTotal,
  } = useDoubanInfo(resolvedDoubanId > 0 ? resolvedDoubanId : null);

  const primarySummary = (doubanDetail?.summary || '').trim();
  const tmdbSummary = (tmdbDetail?.overview || '').trim();

  const mergedDetail = useMemo(() => {
    if (doubanDetail) {
      return {
        ...doubanDetail,
        title: doubanDetail.title || tmdbDetail?.title || title,
        original_title:
          doubanDetail.original_title || tmdbDetail?.originalTitle || '',
        genres:
          doubanDetail.genres && doubanDetail.genres.length > 0
            ? doubanDetail.genres
            : tmdbDetail?.genres,
        countries:
          doubanDetail.countries && doubanDetail.countries.length > 0
            ? doubanDetail.countries
            : tmdbDetail?.countries,
        durations:
          doubanDetail.durations && doubanDetail.durations.length > 0
            ? doubanDetail.durations
            : tmdbDetail?.durations,
        directors:
          doubanDetail.directors && doubanDetail.directors.length > 0
            ? doubanDetail.directors
            : tmdbDetail?.directors,
        casts:
          doubanDetail.casts && doubanDetail.casts.length > 0
            ? doubanDetail.casts
            : tmdbDetail?.casts,
        summary: primarySummary || fallbackSummary || tmdbSummary,
      };
    }

    return {
      id: String(resolvedTmdbId || title || 'fallback'),
      title: tmdbDetail?.title || title,
      original_title: tmdbDetail?.originalTitle || '',
      year: tmdbDetail?.year || normalizedYear || year,
      summary: fallbackSummary || tmdbSummary,
      genres: tmdbDetail?.genres || [],
      countries: tmdbDetail?.countries || [],
      durations: tmdbDetail?.durations || [],
      directors: tmdbDetail?.directors || [],
      casts: tmdbDetail?.casts || [],
      rating: tmdbDetail?.rating
        ? {
            max: 10,
            average: tmdbDetail.rating,
            stars: '',
            min: 0,
          }
        : undefined,
    };
  }, [
    doubanDetail,
    fallbackSummary,
    normalizedYear,
    primarySummary,
    resolvedTmdbId,
    title,
    tmdbDetail,
    tmdbSummary,
    year,
  ]);

  const primarySummaryLabel = primarySummary
    ? '豆瓣简介'
    : tmdbSummary && !fallbackSummary
      ? 'TMDB 简介'
      : '简介';
  const secondarySummary =
    tmdbSummary && tmdbSummary !== (primarySummary || fallbackSummary || '')
      ? tmdbSummary
      : undefined;
  const showMetaLoading =
    (detailLoading || tmdbLoading) &&
    !primarySummary &&
    !fallbackSummary &&
    !tmdbSummary;

  if (!title && !mergedDetail.summary && !tmdbLoading && !detailLoading) {
    return null;
  }

  return (
    <div className='mt-8 space-y-8 pb-8'>
      <MovieMetaInfo
        detail={mergedDetail}
        loading={showMetaLoading}
        showCast={true}
        showSummary={true}
        showTags={true}
        primarySummaryLabel={primarySummaryLabel}
        secondarySummary={secondarySummary}
        secondarySummaryLabel='TMDB 简介'
        secondarySummaryLoading={tmdbLoading && !secondarySummary}
      />

      <TmdbSupplementPanel detail={tmdbDetail} loading={tmdbLoading} />

      {resolvedDoubanId > 0 ? (
        <>
          <MovieRecommends
            recommends={recommends}
            loading={recommendsLoading}
            maxDisplay={10}
          />

          <MovieReviews
            comments={comments}
            loading={commentsLoading}
            total={commentsTotal}
            doubanId={resolvedDoubanId}
            maxDisplay={6}
          />
        </>
      ) : null}

      {tmdbEnabled && resolvedTmdbId > 0 ? (
        <p className='text-xs text-gray-500 dark:text-gray-400'>
          当前页面已启用 TMDB 元数据补全。
        </p>
      ) : null}
    </div>
  );
};

// FavoriteIcon 组件
const FavoriteIcon = ({ filled }: { filled: boolean }) => {
  if (filled) {
    return (
      <svg
        className='h-7 w-7'
        viewBox='0 0 24 24'
        xmlns='http://www.w3.org/2000/svg'
      >
        <path
          d='M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z'
          fill='#ef4444' /* Tailwind red-500 */
          stroke='#ef4444'
          strokeWidth='2'
          strokeLinecap='round'
          strokeLinejoin='round'
        />
      </svg>
    );
  }
  return (
    <Heart className='h-7 w-7 stroke-1 text-gray-600 dark:text-gray-300' />
  );
};

export default function PlayPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <PlayPageClient />
    </Suspense>
  );
}
