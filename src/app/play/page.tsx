/* eslint-disable @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps, no-console */

'use client';

// NOTE: 这些重型库通过页面级代码分割自动懒加载（play 页面独立 chunk）
import Hls from 'hls.js';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Columns2,
  FastForward,
  Heart,
  Layers,
  LoaderCircle,
  RectangleHorizontal,
} from 'lucide-react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';

import { getAllPlayRecords, type PlayRecord } from '@/lib/db.client';
import { consumeDetailSourcesCache } from '@/lib/detail-sources-cache';
import { findLatestMatchingPlayRecord } from '@/lib/play-record-dedupe';
import {
  compatibleDuration,
  mapResumePosition,
  matchEpisode,
} from '@/lib/player/episode-match';
import {
  describeHlsError,
  findUnsupportedHlsVideoCodec,
} from '@/lib/player/hls-config';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { matchesPlayTarget } from '@/lib/player/more-sources';
import { sortByPlaybackHistory } from '@/lib/player/source-cooldown';
import { recordSourceThroughput } from '@/lib/player/source-throughput';
import { SearchResult } from '@/lib/types';
import { generateCacheKey, globalCache } from '@/lib/unified-cache';
import { useAudioTracks } from '@/hooks/play/useAudioTracks';
import { usePlayKeyboardAndWakeLock } from '@/hooks/play/usePlayKeyboardAndWakeLock';
import {
  extractMetadataYear,
  isMetadataTitleMatch,
  normalizeMetadataTitle,
  type TmdbSupplementDetail,
  usePlayMetadata,
} from '@/hooks/play/usePlayMetadata';
import { usePlayPersistence } from '@/hooks/play/usePlayPersistence';
import { formatSkipTime, useSkipConfig } from '@/hooks/play/useSkipConfig';
import { useSourceProbing } from '@/hooks/play/useSourceProbing';
import { isIOSPlatform, useCast } from '@/hooks/useCast';
import { type DoubanComment, useDoubanInfo } from '@/hooks/useDoubanInfo';

import EpisodeSelector from '@/components/EpisodeSelector';
import { MovieMetaInfo } from '@/components/MovieMetaInfo';
import { MovieRecommends } from '@/components/MovieRecommends';
import { MovieReviews } from '@/components/MovieReviews';
import PageLayout from '@/components/PageLayout';
import DecoPlayer from '@/components/player/DecoPlayer';
import type {
  DecoPlayerHandle,
  PlayerCast,
  PlayerSettingItem,
  VideoFitMode,
} from '@/components/player/types';
import type { SkipConfigPanelProps } from '@/components/SkipConfigPanel';
import Toast from '@/components/Toast';
import { Modal } from '@/components/ui/Modal';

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

const PLAYER_PLAYBACK_RATE_KEY = 'decotv_player_playback_rate';
const PLAYER_VOLUME_KEY = 'decotv_player_volume';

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

function PlayPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();

  // -----------------------------------------------------------------------------
  // 状态变量（State）
  // -----------------------------------------------------------------------------
  const [loading, setLoading] = useState(true);
  const [loadingMessage, setLoadingMessage] = useState('正在搜索播放源');
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<SearchResult | null>(null);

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

  // 画面比例模式（适应 / 铺满 / 去黑边 / 拉伸）
  const [videoFit, setVideoFit] = useState<VideoFitMode>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('player_video_fit');
      if (
        saved === 'contain' ||
        saved === 'cover' ||
        saved === 'crop' ||
        saved === 'fill'
      ) {
        return saved;
      }
    }
    return 'contain';
  });

  // 窗口模式容器宽高比，随片源原始宽高比自适应（默认 16:9）
  const [videoAspectRatio, setVideoAspectRatio] = useState<number>(16 / 9);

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
  // URL 显式指定的起始集数（从 0 开始，由详情页选集传入；有该参数时从头播放对应集）
  const [explicitEpisodeIndex] = useState<number | null>(() => {
    const raw = searchParams.get('index');
    if (raw === null || raw.trim() === '') return null;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0) return null;
    return parsed;
  });

  const explicitEpisodeTitle = searchParams.get('episodeTitle') || undefined;
  // 集数相关
  const [currentEpisodeIndex, setCurrentEpisodeIndex] = useState(
    () => explicitEpisodeIndex ?? 0,
  );

  const currentSourceRef = useRef(currentSource);
  const currentIdRef = useRef(currentId);
  const videoTitleRef = useRef(videoTitle);
  const videoYearRef = useRef(videoYear);
  const detailRef = useRef<SearchResult | null>(detail);
  const currentEpisodeIndexRef = useRef(currentEpisodeIndex);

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
  const progressReadyRef = useRef(false);
  const pendingSwitch = useRef<{
    source: string;
    id: string;
    position: number;
    duration: number;
    previousSource: string;
    previousId: string;
    started: boolean;
  } | null>(null);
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

  // 影院宽屏模式（仅桌面端有效，持久化到 localStorage: deco-play-theater）
  const [isTheaterMode, setIsTheaterMode] = useState(false);
  const [isDescExpanded, setIsDescExpanded] = useState(false);

  useEffect(() => {
    try {
      setIsTheaterMode(localStorage.getItem('deco-play-theater') === '1');
    } catch {
      // 忽略隐私模式 localStorage 异常
    }
  }, []);

  const toggleTheaterMode = () => {
    setIsTheaterMode((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('deco-play-theater', next ? '1' : '0');
      } catch {
        // 忽略写入异常
      }
      return next;
    });
  };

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

  const privateProgressPausedRef = useRef(false);

  // 显示 Toast 通知
  const showToast = (
    message: string,
    type: 'success' | 'error' | 'info' = 'info',
  ) => {
    setToast({ show: true, message, type });
  };

  // 换源加载状态
  const [isVideoLoading, setIsVideoLoading] = useState(true);
  const [videoLoadingStage, setVideoLoadingStage] = useState<
    'initing' | 'sourceChanging'
  >('initing');

  const playerRef = useRef<DecoPlayerHandle | null>(null);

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

  const cleanupPlayerRef = useRef<() => void>(() => {});
  const wakeLockCallbacksRef = useRef<{
    requestWakeLock: () => Promise<void>;
    releaseWakeLock: () => Promise<void>;
  }>({
    requestWakeLock: async () => {},
    releaseWakeLock: async () => {},
  });

  const {
    audioTracks,
    isAudioTrackSwitching,
    playerAudioTracks,
    resetPendingPrivateAudioSwitch,
    handlePlayerAudioTrackSelect,
    handleHlsAudioTracksUpdated,
    handleHlsAudioTrackSwitched,
  } = useAudioTracks({
    currentSource,
    currentId,
    currentEpisodeIndex,
    detail,
    videoUrl,
    setVideoUrl,
    playerRef,
    resumeTimeRef,
    privateProgressPausedRef,
  });

  const {
    favorited,
    saveIntervalRef,
    saveCurrentPlayProgress,
    reportPrivateLibraryProgress,
    maybeSaveProgressOnTimeUpdate,
    handleToggleFavorite,
  } = usePlayPersistence({
    currentSource,
    currentId,
    currentEpisodeIndex,
    detail,
    videoUrl,
    searchTitle,
    initialPrivateConnectorId,
    initialPrivateSourceItemId,
    currentSourceRef,
    currentIdRef,
    videoTitleRef,
    detailRef,
    currentEpisodeIndexRef,
    playerRef,
    resumeTimeRef,
    privateProgressPausedRef,
    progressReadyRef,
    onBeforeUnloadCleanup: () => {
      void wakeLockCallbacksRef.current.releaseWakeLock();
      cleanupPlayerRef.current();
    },
    onVisibilityHidden: () => {
      void wakeLockCallbacksRef.current.releaseWakeLock();
    },
    onVisibilityVisible: () => {
      if (playerRef.current && !playerRef.current.paused) {
        void wakeLockCallbacksRef.current.requestWakeLock();
      }
    },
  });

  // ---------------------------------------------------------------------------
  // 集数切换
  // ---------------------------------------------------------------------------
  const handleEpisodeChange = (episodeNumber: number) => {
    if (
      episodeNumber < 0 ||
      episodeNumber >= (detailRef.current?.episodes.length || 0) ||
      episodeNumber === currentEpisodeIndexRef.current
    )
      return;
    void saveCurrentPlayProgress();
    progressReadyRef.current = false;
    resumeTimeRef.current = null;
    pendingSwitch.current = null;
    setCurrentEpisodeIndex(episodeNumber);
  };

  const handlePreviousEpisode = () =>
    handleEpisodeChange(currentEpisodeIndexRef.current - 1);
  const handleNextEpisode = () =>
    handleEpisodeChange(currentEpisodeIndexRef.current + 1);

  const { requestWakeLock, releaseWakeLock } = usePlayKeyboardAndWakeLock({
    detailRef,
    currentEpisodeIndexRef,
    onPreviousEpisode: handlePreviousEpisode,
    onNextEpisode: handleNextEpisode,
  });
  wakeLockCallbacksRef.current = { requestWakeLock, releaseWakeLock };

  const {
    skipConfig,
    skipConfigRef,
    isSkipConfigPanelOpen,
    setIsSkipConfigPanelOpen,
    handleSkipConfigChange,
    migrateSkipConfig,
    checkAndApplySkip,
  } = useSkipConfig({
    currentSource,
    currentId,
    currentSourceRef,
    currentIdRef,
    currentEpisodeIndexRef,
    detailRef,
    playerRef,
    showToast,
    onNextEpisode: handleNextEpisode,
  });

  // 处理换源
  const handleSourceChange = async (
    newSource: string,
    newId: string,
    newTitle: string,
  ) => {
    try {
      const newDetail = availableSources.find(
        (item) => item.source === newSource && item.id === newId,
      );
      if (!newDetail || (currentSource === newSource && currentId === newId)) {
        setIsVideoLoading(false);
        return;
      }
      const targetIndex = matchEpisode(
        newDetail,
        currentEpisodeIndexRef.current,
        detailRef.current,
      );
      if (targetIndex < 0) {
        setIsVideoLoading(false);
        showToast('该源没有可确认的对应集，已保留当前播放', 'info');
        return;
      }
      const player = playerRef.current;
      const position =
        pendingSwitch.current?.position ??
        (resumeTimeRef.current || player?.currentTime || 0);
      const duration = pendingSwitch.current?.duration || player?.duration || 0;
      const measured = sourceVideoInfoMap.get(newSource + '-' + newId);
      if (!compatibleDuration(duration, measured?.durationSeconds, position)) {
        setIsVideoLoading(false);
        showToast('该源时长与当前集不符，已保留当前播放', 'info');
        return;
      }
      setVideoLoadingStage('sourceChanging');
      setIsVideoLoading(true);
      void saveCurrentPlayProgress();
      progressReadyRef.current = false;
      pendingSwitch.current = {
        source: newSource,
        id: newId,
        position,
        duration,
        previousSource: pendingSwitch.current?.previousSource || currentSource,
        previousId: pendingSwitch.current?.previousId || currentId,
        started: false,
      };
      resumeTimeRef.current = position;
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

  const {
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
  } = useSourceProbing({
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
    onSwitchSource: handleSourceChange,
  });
  cleanupPlayerRef.current = cleanupPlayer;

  // 进入页面时直接获取全部源信息
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const target = {
      title: videoTitle || searchTitle,
      year: videoYear,
      searchType,
    };
    const appendSources = (sources: SearchResult[]) => {
      if (!active || !sources.length) return;
      setAvailableSources((previous) => {
        const seen = new Set(
          previous.map((item) => JSON.stringify([item.source, item.id])),
        );
        return previous.concat(
          sources.filter((item) => {
            const key = JSON.stringify([item.source, item.id]);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          }),
        );
      });
    };
    const fetchSourceDetail = async (
      source: string,
      id: string,
    ): Promise<SearchResult[]> => {
      try {
        const detailResponse = await fetch(
          `/api/detail?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`,
          { cache: 'no-store', signal: controller.signal },
        );
        if (!detailResponse.ok) throw new Error('获取视频详情失败');
        const detailData = (await detailResponse.json()) as SearchResult;
        appendSources([detailData]);
        return [detailData];
      } catch (err) {
        if (!controller.signal.aborted) console.error('获取视频详情失败:', err);
        return [];
      }
    };
    const fetchSourcesData = async (
      query: string,
      episodeIndex: Promise<{ index: number; title?: string }>,
    ): Promise<SearchResult[]> => {
      const identity = { year: videoYear, searchType };
      const cachedSources = consumeDetailSourcesCache(target.title, identity);
      const valid = (results: SearchResult[]) =>
        results.filter(
          (result) =>
            result &&
            typeof result.title === 'string' &&
            Array.isArray(result.episodes) &&
            matchesPlayTarget(result, target),
        );
      const collected = valid(cachedSources || []);
      appendSources(collected);
      if (!query.trim()) return collected;
      setSourceSearchLoading(true);

      // 每个站点返回后立即追加；首批可播放结果短暂聚合，慢站点继续在后台搜索。
      return new Promise<SearchResult[]>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve([...collected]);
        };
        const consider = async () => {
          const { index, title } = await episodeIndex;
          if (
            settled ||
            !collected.some(
              (item) => matchEpisode(item, index, null, title) >= 0,
            )
          )
            return;
          if (collected.length >= 3) finish();
          else if (!timer) timer = setTimeout(finish, 350);
        };
        void consider();
        void (async () => {
          try {
            const response = await fetch(
              `/api/search/ws?q=${encodeURIComponent(query.trim())}`,
              {
                cache: 'no-store',
                signal: controller.signal,
              },
            );
            if (!response.ok || !response.body) throw new Error('流式搜索失败');
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
              const { value, done } = await reader.read();
              buffer += decoder.decode(value, { stream: !done });
              const events = buffer.split(/\r?\n\r?\n/);
              buffer = events.pop() || '';
              for (const event of events) {
                const data = event
                  .split(/\r?\n/)
                  .filter((line) => line.startsWith('data:'))
                  .map((line) => line.slice(5).trim())
                  .join('\n');
                if (!data) continue;
                try {
                  const message = JSON.parse(data);
                  if (
                    message.type !== 'source_result' ||
                    !Array.isArray(message.results)
                  )
                    continue;
                  const incoming = valid(message.results);
                  const seen = new Set(
                    collected.map((item) =>
                      JSON.stringify([item.source, item.id]),
                    ),
                  );
                  const fresh = incoming.filter((item) => {
                    const key = JSON.stringify([item.source, item.id]);
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                  });
                  collected.push(...fresh);
                  appendSources(fresh);
                  void consider();
                } catch {
                  // 忽略无效事件，继续读取其他站点。
                }
              }
              if (done) break;
            }
          } catch (err) {
            if (!controller.signal.aborted && active) {
              if (!collected.length) {
                try {
                  const fallback = await fetch(
                    '/api/search?q=' + encodeURIComponent(query.trim()),
                    { cache: 'no-store', signal: controller.signal },
                  );
                  if (!fallback.ok) throw new Error('搜索失败');
                  const items = valid((await fallback.json()).results || []);
                  appendSources(items);
                  collected.push(...items);
                } catch {
                  if (active)
                    setSourceSearchError(
                      err instanceof Error ? err.message : '搜索失败',
                    );
                }
              }
            }
          } finally {
            if (active) setSourceSearchLoading(false);
            finish();
          }
        })();
      });
    };

    const initAll = async () => {
      if (!currentSource && !currentId && !videoTitle && !searchTitle) {
        setError('缺少必要参数');
        setLoading(false);
        return;
      }
      setLoading(true);
      setLoadingMessage(
        currentSource && currentId ? '正在解析影片详情' : '正在搜索播放源',
      );

      const recordsPromise = getAllPlayRecords().catch(
        (): Record<string, PlayRecord> => ({}),
      );
      const historyPromise = recordsPromise.then((records) =>
        findLatestMatchingPlayRecord(records, {
          title: videoTitle || searchTitle,
          year: videoYear,
        }),
      );
      const searchPromise = fetchSourcesData(
        searchTitle || videoTitle,
        historyPromise.then((history) => ({
          index: explicitEpisodeIndex ?? Math.max(0, (history?.index || 1) - 1),
          title:
            explicitEpisodeIndex === null
              ? history?.episode_title
              : explicitEpisodeTitle,
        })),
      );
      const explicitPromise =
        currentSource && currentId && !needPreferRef.current
          ? fetchSourceDetail(currentSource, currentId)
          : null;
      const historyDetailsPromise = historyPromise.then((history) =>
        history && (!currentSource || !currentId || needPreferRef.current)
          ? fetchSourceDetail(history.source, history.id)
          : [],
      );
      const exactRecord =
        currentSource && currentId
          ? (await recordsPromise)[currentSource + '+' + currentId]
          : undefined;
      const matchedHistory =
        (await historyPromise) ??
        (exactRecord
          ? { ...exactRecord, source: currentSource, id: currentId }
          : null);
      if (!active) return;
      const targetIndex =
        explicitEpisodeIndex ?? Math.max(0, (matchedHistory?.index || 1) - 1);
      const savedTitle =
        explicitEpisodeIndex === null
          ? matchedHistory?.episode_title
          : explicitEpisodeTitle;
      const hasEpisode = (items: SearchResult[]) =>
        items.some(
          (item) => matchEpisode(item, targetIndex, null, savedTitle) >= 0,
        );
      let sourcesInfo: SearchResult[];
      if (explicitPromise) {
        const explicitDetails = await explicitPromise;
        sourcesInfo = explicitDetails.length
          ? explicitDetails
          : await searchPromise;
      } else {
        // 历史详情和搜索同时进行，先有可用结果就短暂等待另一方，避免慢站点阻塞起播。
        const first = await Promise.race([
          searchPromise.then((items) => ({ kind: 'search' as const, items })),
          historyDetailsPromise.then(async (items) =>
            hasEpisode(items)
              ? { kind: 'history' as const, items }
              : searchPromise.then((results) => ({
                  kind: 'search' as const,
                  items: results,
                })),
          ),
        ]);
        const other =
          first.kind === 'search' ? historyDetailsPromise : searchPromise;
        const additional = hasEpisode(first.items)
          ? await Promise.race([
              other,
              new Promise<SearchResult[]>((resolve) =>
                setTimeout(() => resolve([]), 350),
              ),
            ])
          : await other;
        const seen = new Set(
          first.items.map((item) => JSON.stringify([item.source, item.id])),
        );
        sourcesInfo = first.items.concat(
          additional.filter(
            (item) => !seen.has(JSON.stringify([item.source, item.id])),
          ),
        );
      }
      if (!active) return;

      if (sourcesInfo.length === 0) {
        setError('未找到匹配结果');
        setLoading(false);
        return;
      }

      const reference =
        explicitEpisodeIndex === null
          ? sourcesInfo.find(
              (item) =>
                item.source === matchedHistory?.source &&
                item.id === matchedHistory?.id,
            )
          : sourcesInfo.find(
              (item) => item.source === currentSource && item.id === currentId,
            );
      const resolveIndex = (item: SearchResult) =>
        matchEpisode(item, targetIndex, reference, savedTitle);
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
      } else {
        const candidates = sourcesInfo.filter(
          (source) => resolveIndex(source) >= 0,
        );
        if (!candidates.length) {
          setError(`暂无第 ${targetIndex + 1} 集的可用播放源`);
          setLoading(false);
          return;
        }
        const historyTarget = candidates.find(
          (source) =>
            source.source === matchedHistory?.source &&
            source.id === matchedHistory?.id,
        );
        if (optimizationEnabled && candidates.length > 1) {
          setLoadingMessage('正在优选最佳线路');
          const position =
            explicitEpisodeIndex === null ? matchedHistory?.play_time || 0 : 0;
          detailData = await preferBestSource(
            sourcesInfo,
            candidates,
            targetIndex,
            position,
            historyTarget,
            reference,
            savedTitle,
            explicitEpisodeIndex === null
              ? matchedHistory?.total_time
              : undefined,
          );
          if (!active) return;
        } else {
          detailData = historyTarget || sortByPlaybackHistory(candidates)[0];
        }
      }

      const nextEpisodeIndex = resolveIndex(detailData);
      if (nextEpisodeIndex < 0) {
        setError('当前源缺少对应集，请选择其他播放源');
        setLoading(false);
        return;
      }
      resumeTimeRef.current =
        explicitEpisodeIndex === null ? matchedHistory?.play_time || 0 : 0;
      setNeedPrefer(false);
      setCurrentSource(detailData.source);
      setCurrentId(detailData.id);
      setVideoYear(detailData.year);
      setVideoTitle(detailData.title || videoTitleRef.current);
      setVideoCover(detailData.poster);
      setVideoDoubanId(detailData.douban_id || 0);
      setVideoTmdbId(detailData.tmdb_id || 0);
      setDetail(detailData);
      if (nextEpisodeIndex !== currentEpisodeIndex) {
        setCurrentEpisodeIndex(nextEpisodeIndex);
      }

      // 规范URL参数
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set('source', detailData.source);
      newUrl.searchParams.set('id', detailData.id);
      newUrl.searchParams.set('year', detailData.year);
      newUrl.searchParams.set('title', detailData.title);
      newUrl.searchParams.delete('prefer');
      newUrl.searchParams.delete('index');
      newUrl.searchParams.delete('episodeTitle');
      window.history.replaceState({}, '', newUrl.toString());

      setLoading(false);
    };

    void initAll().catch(() => {
      if (active) {
        setError('播放初始化失败，请重试');
        setLoading(false);
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 播放器回调（DecoPlayer）
  // ---------------------------------------------------------------------------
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
    if (!resumeTimeRef.current && !playerRef.current?.video?.seeking) {
      const pending = pendingSwitch.current;
      if (!pending) progressReadyRef.current = true;
      else if (
        pending.source === currentSourceRef.current &&
        pending.id === currentIdRef.current
      )
        pending.started = true;
    }
    startPlaybackVisualWatchdog();
  };

  // 视频可播放时恢复播放进度更可靠
  const handlePlayerCanPlay = () => {
    markPlaybackVisible();
    const player = playerRef.current;
    if (!player) return;

    const pending = pendingSwitch.current;
    if (
      pending &&
      (pending.source !== currentSourceRef.current ||
        pending.id !== currentIdRef.current)
    )
      return;
    if (
      pending &&
      !compatibleDuration(pending.duration, player.duration, pending.position)
    ) {
      player.pause();
      autoSwitchToNextVerifiedSourceRef.current(
        '备用源时长不符，可能是其他集',
        'media',
      );
      return;
    }
    // 若存在需要恢复的播放进度，则跳转
    if (resumeTimeRef.current && resumeTimeRef.current > 0) {
      try {
        const duration = player.duration || 0;
        let target = pending
          ? mapResumePosition(resumeTimeRef.current, pending.duration, duration)
          : resumeTimeRef.current;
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

  const preloadedNextEpisodeUrlRef = useRef('');

  const handlePlayerTimeUpdate = (currentTime: number, duration: number) => {
    const player = playerRef.current;
    if (!player) return;
    const now = Date.now();

    const pending = pendingSwitch.current;
    if (
      !progressReadyRef.current &&
      !player.paused &&
      !player.video?.seeking &&
      !resumeTimeRef.current &&
      currentTime > 0 &&
      duration > 0
    ) {
      if (pending) {
        if (
          !pending.started ||
          pending.source !== currentSourceRef.current ||
          pending.id !== currentIdRef.current ||
          currentTime < Math.min(pending.position, duration - 5) - 2 ||
          !compatibleDuration(pending.duration, duration, pending.position)
        )
          return;
        pendingSwitch.current = null;
        void migrateSkipConfig(
          pending.previousSource,
          pending.previousId,
          pending.source,
          pending.id,
        );
      }
      progressReadyRef.current = true;
      void saveCurrentPlayProgress();
    }
    if (!progressReadyRef.current) return;
    // 播放到片尾前 90 秒时，后台预热下一集 m3u8（建连 + 服务端去广告预热）
    if (duration > 0 && duration - currentTime <= 90) {
      const nextIndex = currentEpisodeIndexRef.current + 1;
      const nextUrl = detailRef.current?.episodes?.[nextIndex];
      if (
        nextUrl &&
        nextUrl !== preloadedNextEpisodeUrlRef.current &&
        isLikelyHlsUrl(nextUrl)
      ) {
        preloadedNextEpisodeUrlRef.current = nextUrl;
        void fetch(nextUrl, { method: 'GET' }).catch(() => {});
      }
    }

    // 跳过片头片尾，检查频率限制为 1.5 秒一次
    checkAndApplySkip(currentTime, duration, now);

    // 定时保存播放进度
    maybeSaveProgressOnTimeUpdate(now);
  };

  const handlePlayerError = ({ message }: { message: string }) => {
    console.error('播放器错误:', message);
    resetPendingPrivateAudioSwitch();
    // hls.js 的致命错误由 hls 事件处理器统一处理（含一次恢复重试），
    // 这里只处理原生播放路径，避免两边重复触发换源
    if (playerRef.current?.hls) return;
    if ((playerRef.current?.currentTime || 0) > 0) {
      const code = playerRef.current?.video?.error?.code;
      if (!code || code === 1) return;
    }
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
    }
  };

  const handleHlsError = (hls: Hls, data: any) => {
    console.error('HLS Error:', data);
    if (!data?.fatal) return;

    const {
      message,
      kind: hlsFailureKind,
      failFast,
      slow,
    } = describeHlsError(String(data?.details || ''));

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
        // 分片下载慢：没有备用源时恢复加载，继续缓冲而不是报错
        if (
          !autoSwitchToNextVerifiedSourceRef.current(
            message,
            hlsFailureKind,
            slow,
          ) &&
          slow
        ) {
          hls.startLoad();
        }
        break;
      case Hls.ErrorTypes.MEDIA_ERROR:
        if (hlsRecoveryRef.current.media < 1) {
          hlsRecoveryRef.current.media += 1;
          console.log('媒体错误，尝试恢复...');
          hls.recoverMediaError();
          return;
        }
        hls.stopLoad();
        autoSwitchToNextVerifiedSourceRef.current(message, hlsFailureKind);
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
    hls.on(Hls.Events.FRAG_LOADED, (_, data) => {
      addPlaybackBytes(data.payload.byteLength);
      // 记下本机实际下载速度，下次选源时参考
      const { loaded, loading } = data.frag.stats;
      recordSourceThroughput(
        currentSourceRef.current,
        loaded,
        loading.end - loading.start,
      );
    });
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

  const VIDEO_FIT_ORDER: VideoFitMode[] = ['contain', 'cover', 'crop', 'fill'];
  const VIDEO_FIT_LABELS: Record<VideoFitMode, string> = {
    contain: '适应',
    cover: '铺满',
    crop: '去黑边',
    fill: '拉伸',
  };

  const handleCycleVideoFit = () => {
    const next =
      VIDEO_FIT_ORDER[
        (VIDEO_FIT_ORDER.indexOf(videoFit) + 1) % VIDEO_FIT_ORDER.length
      ];
    setVideoFit(next);
    try {
      localStorage.setItem('player_video_fit', next);
    } catch {
      // ignore
    }
    playerRef.current?.notice(`画面比例：${VIDEO_FIT_LABELS[next]}`);
  };

  const handleVideoResize = (width: number, height: number) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || height <= 0) {
      return;
    }
    const clamped = Math.min(Math.max(width / height, 4 / 3), 2.4);
    setVideoAspectRatio((prev) =>
      Math.abs(prev - clamped) > 0.02 ? clamped : prev,
    );
  };

  const playerSettingItems: PlayerSettingItem[] = [
    {
      id: 'video-fit',
      label: '画面比例',
      type: 'action',
      value: VIDEO_FIT_LABELS[videoFit],
      onSelect: handleCycleVideoFit,
    },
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
          : formatSkipTime(skipConfig.intro_time),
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
          : `-${formatSkipTime(-skipConfig.outro_time)}`,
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

  // 手机上选集、换源用统一 Modal（variant="sheet"）
  const [isMobileSheetOpen, setIsMobileSheetOpen] = useState(false);
  const [mobileSheetTab, setMobileSheetTab] = useState<'episodes' | 'sources'>(
    'episodes',
  );
  const [mobileTab, setMobileTab] = useState<'intro' | 'reviews'>('intro');
  const openMobileSheet = (tab: 'episodes' | 'sources') => {
    setMobileSheetTab(tab);
    setIsMobileSheetOpen(true);
  };
  const [isNarrowScreen, setIsNarrowScreen] = useState(false);
  const episodePanelRef = useRef<HTMLDivElement | null>(null);
  const episodeStripRef = useRef<HTMLDivElement | null>(null);

  // 移动端选集快选条：把当前集滚到可见区域中间（只滚动快选条本身，不滚动页面）
  useEffect(() => {
    const strip = episodeStripRef.current;
    const current = strip?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!strip || !current) return;
    strip.scrollTo({
      left: Math.max(
        0,
        current.offsetLeft - (strip.clientWidth - current.clientWidth) / 2,
      ),
      behavior: 'smooth',
    });
  }, [currentEpisodeIndex, totalEpisodes, mobileTab]);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)');
    const update = () => setIsNarrowScreen(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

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
        <div
          className='mx-auto flex w-full max-w-7xl flex-col gap-3.5 md:gap-5 px-4 sm:px-6 lg:px-8 pt-0 md:pt-4 pb-12'
          aria-busy='true'
        >
          {/* 放映厅结构骨架：与真实播放页 1:1 对齐，加载完成后原地无缝衔接 */}
          <div
            className={`-mx-4 sm:-mx-6 pt-2 md:mx-0 md:pt-0 grid gap-4 ${
              isTheaterMode ? 'grid-cols-1' : 'grid-cols-1 md:grid-cols-4'
            }`}
          >
            {/* 16:9 黑色放映幕布 */}
            <div className={isTheaterMode ? 'col-span-1' : 'md:col-span-3'}>
              <div className='relative flex w-full aspect-video max-h-[80dvh] flex-col items-center justify-center overflow-hidden rounded-none md:rounded-2xl border-y md:border border-[var(--border-subtle)] bg-[#060709] shadow-[0_20px_56px_rgba(0,0,0,0.55)]'>
                <div
                  aria-hidden='true'
                  className='pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_55%_45%_at_50%_50%,rgba(125,211,252,0.08),transparent_72%)]'
                />
                <div
                  role='status'
                  aria-live='polite'
                  className='relative z-10 flex flex-col items-center gap-3.5'
                >
                  <span
                    aria-hidden='true'
                    className='h-8 w-8 rounded-full border-[1.5px] border-white/12 border-t-white/90 animate-spin'
                  />
                  <p className='text-xs tracking-wide text-[var(--ink-secondary)]'>
                    {loadingMessage}
                  </p>
                </div>
              </div>
            </div>

            {/* 桌面端右侧选集骨架 */}
            <div
              className={`hidden md:flex flex-col gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 ${
                isTheaterMode ? 'col-span-1' : 'md:col-span-1'
              }`}
              aria-hidden='true'
            >
              <div className='flex items-center gap-2'>
                <div className='h-7 w-16 animate-pulse rounded-full bg-white/[0.08]' />
                <div className='h-7 w-16 animate-pulse rounded-full bg-white/[0.05]' />
              </div>
              <div className='grid grid-cols-4 gap-2 pt-1'>
                {Array.from({ length: 16 }).map((_, idx) => (
                  <div
                    key={idx}
                    className='h-9 animate-pulse rounded-lg bg-white/[0.05]'
                  />
                ))}
              </div>
            </div>
          </div>

          {/* 播放器下方信息骨架（优先直接展示真实片名，避免空屏等待感） */}
          <section className='rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 backdrop-blur-md'>
            <div className='flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between'>
              <div className='min-w-0 space-y-2.5'>
                {videoTitle ? (
                  <h1 className='truncate text-xl sm:text-2xl font-semibold tracking-tight text-[var(--ink-primary)]'>
                    {videoTitle}
                  </h1>
                ) : (
                  <div className='h-7 w-48 animate-pulse rounded-lg bg-white/[0.08]' />
                )}
                <div className='flex items-center gap-2' aria-hidden='true'>
                  <div className='h-6 w-24 animate-pulse rounded-full bg-white/[0.06]' />
                  <div className='h-6 w-20 animate-pulse rounded-full bg-white/[0.05]' />
                </div>
              </div>
              <div className='flex items-center gap-2' aria-hidden='true'>
                <div className='h-9 w-20 animate-pulse rounded-full bg-white/[0.06]' />
                <div className='h-9 w-28 animate-pulse rounded-full bg-white/[0.06]' />
                <div className='h-9 w-24 animate-pulse rounded-full bg-white/[0.05]' />
              </div>
            </div>
            <div
              className='mt-4 space-y-2 border-t border-[var(--border-subtle)] pt-3.5'
              aria-hidden='true'
            >
              <div className='h-3.5 w-full animate-pulse rounded bg-white/[0.05]' />
              <div className='h-3.5 w-4/5 animate-pulse rounded bg-white/[0.05]' />
            </div>
          </section>
        </div>
      </PageLayout>
    );
  }

  if (error) {
    return (
      <PageLayout activePath='/play'>
        <div className='flex min-h-[calc(100dvh-10rem)] md:min-h-[calc(100dvh-6rem)] items-center justify-center bg-transparent px-4'>
          <div className='w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-8 text-center backdrop-blur-md'>
            <div className='mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-white/[0.04]'>
              <AlertCircle
                className='h-5 w-5 text-red-400'
                aria-hidden='true'
              />
            </div>

            {/* 错误信息 */}
            <div className='mb-6 space-y-3'>
              <h2 className='text-lg font-semibold text-[var(--ink-primary)]'>
                无法加载影片
              </h2>
              <div className='rounded-xl border border-red-500/30 bg-red-500/10 p-3.5'>
                <p className='text-sm font-medium text-red-300'>{error}</p>
              </div>
              <p className='text-xs sm:text-sm text-[var(--ink-muted)]'>
                请检查网络连接或尝试刷新页面
              </p>
            </div>

            {/* 操作按钮 */}
            <div className='space-y-2.5'>
              <button
                type='button'
                onClick={() =>
                  videoTitle
                    ? router.push(`/search?q=${encodeURIComponent(videoTitle)}`)
                    : router.back()
                }
                className='btn-action w-full py-2.5 text-sm'
              >
                {videoTitle ? '返回搜索' : '返回上页'}
              </button>

              <button
                type='button'
                onClick={() => window.location.reload()}
                className='w-full rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-6 py-2.5 text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
              >
                重新尝试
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

  const renderEpisodeSelector = (
    onPick?: () => void,
    initialTab?: 'episodes' | 'sources',
  ) => (
    <EpisodeSelector
      initialTab={initialTab}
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
      sourceSearchLoading={sourceSearchLoading && availableSources.length === 0}
      sourceSearchError={availableSources.length ? null : sourceSearchError}
      sourceVideoInfoMap={sourceVideoInfoMap}
      sourceTestingKeys={sourceTestingKeys}
      sourceProbeProgress={sourceProbeProgress}
      onManualSpeedTest={handleManualSourceSpeedTest}
      moreSources={moreSources}
      onSearchMoreSources={() => void searchMoreSources()}
    />
  );

  return (
    <PageLayout activePath='/play'>
      <div className='mx-auto flex w-full max-w-7xl flex-col gap-3.5 md:gap-5 px-4 sm:px-6 lg:px-8 pt-0 md:pt-4 pb-12'>
        {/* 第一区域：播放器与选集/换源面板（切换宽屏时仅改外层布局 class，不重建播放器） */}
        <div
          className={`sticky top-[calc(3rem+env(safe-area-inset-top))] z-30 -mx-4 sm:-mx-6 pt-2 bg-[var(--bg-canvas)] md:static md:z-auto md:mx-0 md:pt-0 md:bg-transparent grid gap-4 transition-all duration-300 ease-in-out ${
            isTheaterMode ? 'grid-cols-1' : 'grid-cols-1 md:grid-cols-4'
          }`}
        >
          {/* 播放器（保持 React 树位置不变；移动端全宽贴边最大化画面） */}
          <div className={`${isTheaterMode ? 'col-span-1' : 'md:col-span-3'}`}>
            <div
              className='relative w-full max-h-[80dvh] rounded-none md:rounded-2xl border-y md:border border-[var(--border-subtle)] bg-black shadow-[0_20px_56px_rgba(0,0,0,0.55)]'
              style={{ aspectRatio: String(videoAspectRatio) }}
            >
              {videoUrl ? (
                <DecoPlayer
                  ref={playerRef}
                  fill
                  videoFit={videoFit}
                  className='rounded-none md:rounded-2xl overflow-hidden [&_.dp-player]:rounded-none md:[&_.dp-player]:rounded-[var(--dp-radius)]'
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
                      ? () => openMobileSheet('episodes')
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
                  sourceHint={
                    betterSourceHint
                      ? {
                          text: betterSourceHint.text,
                          onSwitch: () => {
                            const hint = betterSourceHint;
                            setBetterSourceHint(null);
                            void handleSourceChange(
                              hint.source,
                              hint.id,
                              hint.title,
                            );
                          },
                          onDismiss: () => setBetterSourceHint(null),
                        }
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
                  onVideoResize={handleVideoResize}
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
                  // 直连失败改走代理时重新计时，避免把直连耗掉的时间算进起播超时
                  onDirectFallback={() =>
                    armPlaybackStartupTimerRef.current?.()
                  }
                />
              ) : (
                <div className='bg-black w-full h-full rounded-none md:rounded-2xl' />
              )}
            </div>
          </div>

          {/* 选集与换源面板：桌面标准模式在右侧贴合播放器高度，宽屏模式移至下方展开；移动端通过底部抽屉打开 */}
          <div
            ref={episodePanelRef}
            className={`hidden md:block relative ${
              isTheaterMode ? 'col-span-1' : 'md:col-span-1 md:overflow-hidden'
            }`}
          >
            <div
              className={
                isTheaterMode
                  ? 'md:static md:max-h-[420px]'
                  : 'absolute inset-0'
              }
            >
              {renderEpisodeSelector()}
            </div>
          </div>
        </div>

        {/* 桌面端：播放器下方第一层：片名、当前集/片源状态、宽屏切换、收藏、换源入口、跳过片头设置 */}
        <section className='hidden md:block rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 backdrop-blur-md'>
          <div className='flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between'>
            <div className='min-w-0 space-y-1.5'>
              <h1 className='truncate text-xl sm:text-2xl font-semibold tracking-tight text-[var(--ink-primary)]'>
                {videoTitle || '影片标题'}
              </h1>
              <div className='flex flex-wrap items-center gap-2 text-xs sm:text-sm text-[var(--ink-secondary)]'>
                {totalEpisodes > 1 && (
                  <span className='tabular-nums rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2.5 py-0.5 text-[var(--ink-primary)]'>
                    {detail?.episodes_titles?.[currentEpisodeIndex] ||
                      `第 ${currentEpisodeIndex + 1} 集`}{' '}
                    / 共 {totalEpisodes} 集
                  </span>
                )}
                {detail?.source_name && (
                  <span className='rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2.5 py-0.5 text-[var(--ink-secondary)]'>
                    {detail.source_name}
                  </span>
                )}
                {(detail?.year || videoYear) && (
                  <span className='tabular-nums text-[var(--ink-muted)]'>
                    {detail?.year || videoYear}
                  </span>
                )}
                {detail?.type_name && (
                  <span className='text-[var(--ink-muted)]'>
                    {detail.type_name}
                  </span>
                )}
                {skipConfig.enable && skipConfig.preset_name && (
                  <span className='rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2.5 py-0.5 text-xs text-[var(--ink-secondary)]'>
                    跳过预设：{skipConfig.preset_name}
                  </span>
                )}
              </div>
            </div>

            {/* 核心操作栏 */}
            <div className='flex flex-wrap items-center gap-2 shrink-0'>
              {/* 仅桌面端显示：宽屏 / 标准切换 */}
              <button
                type='button'
                onClick={toggleTheaterMode}
                aria-pressed={isTheaterMode}
                className={`hidden md:inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs sm:text-sm font-medium transition-colors ${
                  isTheaterMode
                    ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                    : 'border border-[var(--border-subtle)] bg-white/[0.05] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:bg-white/[0.08] hover:text-[var(--ink-primary)]'
                }`}
                title={isTheaterMode ? '切回标准布局' : '切换影院宽屏'}
              >
                {isTheaterMode ? (
                  <Columns2 className='h-4 w-4' aria-hidden='true' />
                ) : (
                  <RectangleHorizontal className='h-4 w-4' aria-hidden='true' />
                )}
                <span>{isTheaterMode ? '标准' : '宽屏'}</span>
              </button>

              {/* 收藏开关 */}
              <button
                type='button'
                onClick={(e) => {
                  e.stopPropagation();
                  void handleToggleFavorite();
                }}
                aria-pressed={favorited}
                className={`inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs sm:text-sm font-medium transition-colors ${
                  favorited
                    ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                    : 'border border-[var(--border-subtle)] bg-white/[0.05] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:bg-white/[0.08] hover:text-[var(--ink-primary)]'
                }`}
              >
                <Heart
                  className={`h-4 w-4 ${favorited ? 'fill-current' : ''}`}
                  aria-hidden='true'
                />
                <span>{favorited ? '已收藏' : '收藏'}</span>
              </button>

              {/* 桌面端换源定位入口 */}
              <button
                type='button'
                onClick={() => {
                  episodePanelRef.current?.scrollIntoView({
                    behavior: 'smooth',
                    block: 'nearest',
                  });
                }}
                className='hidden md:inline-flex h-9 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-3.5 text-xs sm:text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.08] hover:text-[var(--ink-primary)]'
              >
                <Layers className='h-4 w-4' aria-hidden='true' />
                <span>
                  换源
                  {availableSources.length > 0 ? (
                    <span className='ml-1 tabular-nums opacity-75'>
                      ({availableSources.length})
                    </span>
                  ) : null}
                </span>
              </button>

              {/* 跳过片头片尾设置入口 */}
              <button
                type='button'
                onClick={() => setIsSkipConfigPanelOpen(true)}
                className={`inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs sm:text-sm font-medium transition-colors ${
                  skipConfig.enable
                    ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                    : 'border border-[var(--border-subtle)] bg-white/[0.05] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:bg-white/[0.08] hover:text-[var(--ink-primary)]'
                }`}
              >
                <FastForward className='h-4 w-4' aria-hidden='true' />
                <span>{skipConfig.enable ? '跳过已启' : '跳过片头'}</span>
              </button>
            </div>
          </div>

          {/* 简介：默认显示 3 行，支持展开 */}
          {detail?.desc && (
            <div className='mt-4 border-t border-[var(--border-subtle)] pt-3.5'>
              <p
                className={`text-sm leading-relaxed text-[var(--ink-secondary)] whitespace-pre-line ${
                  isDescExpanded ? '' : 'line-clamp-3'
                }`}
              >
                {detail.desc}
              </p>
              {detail.desc.length > 90 && (
                <button
                  type='button'
                  onClick={() => setIsDescExpanded((prev) => !prev)}
                  className='mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-[var(--ink-primary)] transition-opacity hover:opacity-80'
                >
                  <span>{isDescExpanded ? '收起简介' : '展开简介'}</span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition-transform duration-200 ${
                      isDescExpanded ? 'rotate-180' : ''
                    }`}
                    aria-hidden='true'
                  />
                </button>
              )}
            </div>
          )}
        </section>

        {/* 移动端（参考 B 站）：简介 / 影评 标签页 */}
        <div className='md:hidden -mx-4 sm:-mx-6 border-b border-[var(--border-subtle)] px-4 sm:px-6'>
          <div role='tablist' aria-label='播放页内容' className='flex gap-6'>
            {(
              [
                { key: 'intro', label: '简介' },
                { key: 'reviews', label: '影评' },
              ] as const
            ).map((tab) => {
              const active = mobileTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type='button'
                  role='tab'
                  aria-selected={active}
                  onClick={() => setMobileTab(tab.key)}
                  className={`relative py-2.5 text-[15px] transition-colors ${
                    active
                      ? 'font-semibold text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)]'
                  }`}
                >
                  {tab.label}
                  {active && (
                    <span className='absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-[var(--action)]' />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {mobileTab === 'intro' && (
          <div className='md:hidden space-y-4'>
            {/* 标题 + 简介（点击展开） */}
            <div>
              <button
                type='button'
                onClick={() => setIsDescExpanded((prev) => !prev)}
                aria-expanded={isDescExpanded}
                className='flex w-full items-start justify-between gap-3 text-left'
              >
                <h1
                  className={`text-lg font-semibold leading-snug tracking-tight text-[var(--ink-primary)] ${
                    isDescExpanded ? '' : 'line-clamp-1'
                  }`}
                >
                  {videoTitle || '影片标题'}
                </h1>
                <ChevronDown
                  className={`mt-1 h-4 w-4 shrink-0 text-[var(--ink-secondary)] transition-transform duration-200 ${
                    isDescExpanded ? 'rotate-180' : ''
                  }`}
                  aria-hidden='true'
                />
              </button>
              <div className='mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-muted)]'>
                {(detail?.year || videoYear) && (
                  <span className='tabular-nums'>
                    {detail?.year || videoYear}
                  </span>
                )}
                {detail?.type_name && <span>{detail.type_name}</span>}
                {totalEpisodes > 1 && (
                  <span className='tabular-nums'>共 {totalEpisodes} 集</span>
                )}
              </div>
              {detail?.desc && (
                <p
                  className={`mt-2 text-sm leading-relaxed text-[var(--ink-secondary)] whitespace-pre-line ${
                    isDescExpanded ? '' : 'line-clamp-2'
                  }`}
                >
                  {detail.desc}
                </p>
              )}
            </div>

            {/* 操作 */}
            <div className='flex gap-8 px-1'>
              <button
                type='button'
                onClick={() => void handleToggleFavorite()}
                aria-pressed={favorited}
                className='flex flex-col items-center gap-1 text-xs text-[var(--ink-secondary)]'
              >
                <Heart
                  className={`h-6 w-6 ${
                    favorited ? 'fill-current text-[var(--ink-primary)]' : ''
                  }`}
                  aria-hidden='true'
                />
                <span>{favorited ? '已收藏' : '收藏'}</span>
              </button>
              <button
                type='button'
                onClick={() => setIsSkipConfigPanelOpen(true)}
                aria-pressed={skipConfig.enable}
                className='flex flex-col items-center gap-1 text-xs text-[var(--ink-secondary)]'
              >
                <FastForward
                  className={`h-6 w-6 ${
                    skipConfig.enable ? 'text-[var(--ink-primary)]' : ''
                  }`}
                  aria-hidden='true'
                />
                <span>{skipConfig.enable ? '跳过已启' : '跳过片头'}</span>
              </button>
            </div>

            {/* 选集 */}
            {totalEpisodes > 1 && (
              <div className='rounded-xl bg-[var(--bg-surface)] p-3'>
                <button
                  type='button'
                  onClick={() => openMobileSheet('episodes')}
                  className='flex w-full items-center justify-between gap-3 text-left'
                >
                  <span className='text-sm font-semibold text-[var(--ink-primary)]'>
                    选集
                  </span>
                  <span className='inline-flex items-center gap-0.5 text-xs tabular-nums text-[var(--ink-secondary)]'>
                    {currentEpisodeIndex + 1}/{totalEpisodes}
                    <ChevronRight className='h-4 w-4' aria-hidden='true' />
                  </span>
                </button>
                <div
                  ref={episodeStripRef}
                  className='relative mt-2.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5'
                >
                  {Array.from({ length: totalEpisodes }, (_, idx) => {
                    const isCurrent = idx === currentEpisodeIndex;
                    const label =
                      detail?.episodes_titles?.[idx]?.trim() ||
                      String(idx + 1).padStart(2, '0');
                    return (
                      <button
                        key={idx}
                        type='button'
                        onClick={() => handleEpisodeChange(idx)}
                        aria-current={isCurrent ? 'true' : undefined}
                        className={`h-9 min-w-[3rem] shrink-0 rounded-lg px-3 text-xs tabular-nums transition-colors ${
                          isCurrent
                            ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                            : 'bg-white/[0.06] text-[var(--ink-secondary)]'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 换源 */}
            <button
              type='button'
              onClick={() => openMobileSheet('sources')}
              className='flex w-full items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)] p-3 text-left'
            >
              <span className='text-sm font-semibold text-[var(--ink-primary)]'>
                换源
              </span>
              <span className='inline-flex min-w-0 items-center gap-1 text-xs text-[var(--ink-secondary)]'>
                <span className='truncate'>{detail?.source_name || ''}</span>
                {availableSources.length > 0 && (
                  <span className='shrink-0 tabular-nums'>
                    ({availableSources.length})
                  </span>
                )}
                <ChevronRight className='h-4 w-4 shrink-0' aria-hidden='true' />
              </span>
            </button>
          </div>
        )}

        {/* 豆瓣 / TMDB 富媒体信息区域（TMDB 补充与影评默认折叠按需加载，推荐置底） */}
        <DoubanInfoSection
          mobileTab={mobileTab}
          doubanId={videoDoubanId}
          tmdbId={videoTmdbId}
          title={videoTitle}
          year={videoYear}
          fallbackOverview={detail?.desc}
        />
      </div>

      {/* 移动端选集/换源底部抽屉（统一使用 ui/Modal variant="sheet"） */}
      <Modal
        open={isMobileSheetOpen}
        onClose={() => setIsMobileSheetOpen(false)}
        variant='sheet'
        title='选集 · 换源'
        contentClassName='p-3'
      >
        <div className='h-[65dvh]'>
          {isMobileSheetOpen &&
            renderEpisodeSelector(
              () => setIsMobileSheetOpen(false),
              mobileSheetTab,
            )}
        </div>
      </Modal>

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

function TmdbSupplementPanel({
  detail,
  loading,
}: {
  detail: TmdbSupplementDetail | null;
  loading: boolean;
}) {
  if (!detail && !loading) {
    return (
      <p className='text-sm text-[var(--ink-muted)]'>
        暂未匹配到 TMDB 补充信息（可能未启用 TMDB 或无对应条目）。
      </p>
    );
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

  if (loading && !detail) {
    return (
      <div className='flex items-center gap-2 py-4 text-sm text-[var(--ink-secondary)]'>
        <LoaderCircle className='h-4 w-4 animate-spin text-[var(--accent)]' />
        <span>正在拉取 TMDB 元数据...</span>
      </div>
    );
  }

  if (!detail) return null;

  return (
    <div className='space-y-4'>
      {detail.tagline ? (
        <div className='rounded-xl border border-[var(--border-subtle)] bg-white/[0.04] px-4 py-3 text-sm text-[var(--ink-primary)]'>
          {detail.tagline}
        </div>
      ) : null}

      {metaItems.length > 0 ? (
        <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
          {metaItems.map((item) => (
            <div
              key={item.label}
              className='rounded-xl border border-[var(--border-subtle)] bg-white/[0.03] px-4 py-3'
            >
              <div className='text-xs text-[var(--ink-muted)]'>
                {item.label}
              </div>
              <div className='mt-1 tabular-nums text-sm font-medium text-[var(--ink-primary)]'>
                {item.value}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {detail.directors.length > 0 || detail.casts.length > 0 ? (
        <div className='rounded-xl border border-[var(--border-subtle)] bg-white/[0.03] px-4 py-4'>
          {detail.directors.length > 0 ? (
            <div>
              <div className='text-sm font-medium text-[var(--ink-primary)]'>
                TMDB 导演
              </div>
              <div className='mt-2 flex flex-wrap gap-2'>
                {detail.directors.map((person) => (
                  <span
                    key={`director-${person.id}`}
                    className='inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2.5 py-1 text-xs font-medium text-[var(--ink-secondary)]'
                  >
                    {person.name}
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {detail.casts.length > 0 ? (
            <div className={detail.directors.length > 0 ? 'mt-4' : ''}>
              <div className='text-sm font-medium text-[var(--ink-primary)]'>
                TMDB 主演
              </div>
              <div className='mt-2 flex flex-wrap gap-2'>
                {detail.casts.slice(0, 10).map((person) => (
                  <span
                    key={`cast-${person.id}`}
                    className='inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2.5 py-1 text-xs font-medium text-[var(--ink-secondary)]'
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
        <div className='rounded-xl border border-[var(--border-subtle)] bg-white/[0.03] px-4 py-4'>
          <div className='mb-2 text-sm font-medium text-[var(--ink-primary)]'>
            TMDB 版影片介绍
          </div>
          <p className='whitespace-pre-wrap text-sm leading-7 text-[var(--ink-secondary)]'>
            {detail.overview}
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 仅在手风琴展开后才挂载并触发 usePlayMetadata（不修改 src/hooks/play/）
 */
function TmdbSupplementAccordionBody({
  initialDoubanId,
  initialTmdbId,
  title,
  year,
  fallbackOverview,
}: {
  initialDoubanId: number;
  initialTmdbId: number;
  title: string;
  year: string;
  fallbackOverview?: string;
}) {
  const { tmdbLoading, tmdbDetail } = usePlayMetadata({
    initialDoubanId,
    initialTmdbId,
    title,
    year,
    fallbackOverview,
  });

  return <TmdbSupplementPanel detail={tmdbDetail} loading={tmdbLoading} />;
}

/**
 * 豆瓣短评。数据来自详情接口的热门短评（hotComments）：
 * 单独的短评接口要抓取豆瓣网页，会被 sec.douban.com 反爬拦截，拿不到内容。
 */
function ReviewsAccordionBody({
  doubanId,
  comments,
  loading,
  total,
}: {
  doubanId: number;
  comments: DoubanComment[];
  loading: boolean;
  total: number;
}) {
  return (
    <MovieReviews
      comments={comments}
      loading={loading}
      total={total}
      doubanId={doubanId}
      maxDisplay={6}
    />
  );
}

const DoubanInfoSection = ({
  doubanId: initialDoubanId,
  tmdbId: initialTmdbId,
  title,
  year,
  fallbackOverview,
  mobileTab,
}: {
  mobileTab: 'intro' | 'reviews';
  doubanId: number;
  tmdbId: number;
  title: string;
  year: string;
  fallbackOverview?: string;
}) => {
  const [resolvedDoubanId, setResolvedDoubanId] = useState(initialDoubanId);
  const [isTmdbOpen, setIsTmdbOpen] = useState(false);
  const [isReviewsOpen, setIsReviewsOpen] = useState(false);

  // 影片切换时重置折叠状态
  useEffect(() => {
    setIsTmdbOpen(false);
    setIsReviewsOpen(false);
  }, [initialDoubanId, initialTmdbId, title]);

  // 仅解析豆瓣 ID，不提前请求 TMDB 与影评。
  // 匹配规则与缓存键与 usePlayMetadata 保持一致，避免互相写入不同结果。
  useEffect(() => {
    const normalizedTitle = normalizeMetadataTitle(title);
    const normalizedYear = extractMetadataYear(year);
    if (initialDoubanId > 0 || !normalizedTitle) {
      setResolvedDoubanId(initialDoubanId);
      return;
    }

    const cacheKey = generateCacheKey('douban-resolved-id', {
      title: normalizedTitle,
      year: normalizedYear,
    });
    const cached = globalCache.get<number>(cacheKey);
    if (cached && cached > 0) {
      setResolvedDoubanId(cached);
      return;
    }

    let cancelled = false;
    fetch(
      `/api/douban/proxy?path=movie/search&q=${encodeURIComponent(title.trim())}&count=5`,
    )
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            subjects?: Array<{ title?: string; year?: string; id?: string }>;
          } | null,
        ) => {
          if (cancelled) return;
          const subjects = data?.subjects || [];
          const matched =
            subjects.find((subject) => {
              const subjectYear = extractMetadataYear(subject.year);
              return (
                isMetadataTitleMatch(
                  normalizeMetadataTitle(subject.title || ''),
                  normalizedTitle,
                ) &&
                (!normalizedYear ||
                  !subjectYear ||
                  subjectYear === normalizedYear)
              );
            }) || subjects[0];
          const foundId = Number(matched?.id || 0);
          if (Number.isFinite(foundId) && foundId > 0) {
            globalCache.set(cacheKey, foundId, 7 * 24 * 60 * 60);
            setResolvedDoubanId(foundId);
          }
        },
      )
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [initialDoubanId, title, year]);

  const {
    detail,
    recommends,
    detailLoading,
    recommendsLoading,
    comments,
    commentsLoading,
    commentsTotal,
  } = useDoubanInfo(resolvedDoubanId, {
    fetchDetail: resolvedDoubanId > 0,
    fetchComments: false,
    fetchRecommends: resolvedDoubanId > 0,
  });

  if (!title && !detail && !detailLoading) {
    return null;
  }

  return (
    <div className='space-y-5 pb-4'>
      {/* 移动端「影评」标签页：切到该页时才加载影评 */}
      {mobileTab === 'reviews' && (
        <div className='md:hidden'>
          {resolvedDoubanId > 0 ? (
            <ReviewsAccordionBody
              doubanId={resolvedDoubanId}
              comments={comments}
              loading={commentsLoading}
              total={commentsTotal}
            />
          ) : (
            <p className='py-10 text-center text-sm text-[var(--ink-muted)]'>
              暂无影评
            </p>
          )}
        </div>
      )}

      <div
        className={`space-y-5 ${mobileTab === 'reviews' ? 'hidden md:block' : ''}`}
      >
        {resolvedDoubanId > 0 && (detail || detailLoading) ? (
          <MovieMetaInfo
            detail={detail}
            loading={detailLoading}
            showCast={true}
            showSummary={false}
            showTags={true}
          />
        ) : null}

        {/* TMDB 补充信息：默认折叠，展开后才发请求与渲染 */}
        <section className='rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-md'>
          <button
            type='button'
            onClick={() => setIsTmdbOpen((prev) => !prev)}
            aria-expanded={isTmdbOpen}
            className='flex w-full items-center justify-between gap-3 px-4 py-3.5 sm:px-5 text-left transition-colors hover:bg-white/[0.03] rounded-2xl'
          >
            <div>
              <h3 className='text-sm sm:text-base font-semibold text-[var(--ink-primary)]'>
                信息
              </h3>
            </div>
            <ChevronDown
              className={`h-4 w-4 shrink-0 text-[var(--ink-secondary)] transition-transform duration-200 ${
                isTmdbOpen ? 'rotate-180' : ''
              }`}
              aria-hidden='true'
            />
          </button>
          {isTmdbOpen && (
            <div className='border-t border-[var(--border-subtle)] px-4 py-4 sm:px-5'>
              <TmdbSupplementAccordionBody
                initialDoubanId={resolvedDoubanId}
                initialTmdbId={initialTmdbId}
                title={title}
                year={year}
                fallbackOverview={fallbackOverview}
              />
            </div>
          )}
        </section>

        {/* 豆瓣影评（桌面端）：默认折叠，展开后才发请求与渲染；移动端在「影评」标签页 */}
        {resolvedDoubanId > 0 ? (
          <section className='hidden md:block rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-md'>
            <button
              type='button'
              onClick={() => setIsReviewsOpen((prev) => !prev)}
              aria-expanded={isReviewsOpen}
              className='flex w-full items-center justify-between gap-3 px-4 py-3.5 sm:px-5 text-left transition-colors hover:bg-white/[0.03] rounded-2xl'
            >
              <div>
                <h3 className='text-sm sm:text-base font-semibold text-[var(--ink-primary)]'>
                  影评
                </h3>
              </div>
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-[var(--ink-secondary)] transition-transform duration-200 ${
                  isReviewsOpen ? 'rotate-180' : ''
                }`}
                aria-hidden='true'
              />
            </button>
            {isReviewsOpen && (
              <div className='border-t border-[var(--border-subtle)] px-4 py-4 sm:px-5'>
                <ReviewsAccordionBody
                  doubanId={resolvedDoubanId}
                  comments={comments}
                  loading={commentsLoading}
                  total={commentsTotal}
                />
              </div>
            )}
          </section>
        ) : null}

        {/* 相关推荐置底 */}
        {resolvedDoubanId > 0 ? (
          <MovieRecommends
            recommends={recommends}
            loading={recommendsLoading}
            maxDisplay={10}
          />
        ) : null}
      </div>
    </div>
  );
};

export default function PlayPage() {
  return (
    <Suspense
      fallback={
        <div className='flex min-h-dvh items-center justify-center text-sm text-[var(--ink-secondary)]'>
          加载中...
        </div>
      }
    >
      <PlayPageClient />
    </Suspense>
  );
}
