/* eslint-disable @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps, no-console */

'use client';

// NOTE: 这些重型库通过页面级代码分割自动懒加载（play 页面独立 chunk）
import Hls from 'hls.js';
import { Heart, LoaderCircle } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  type ComponentRef,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { findUnsupportedHlsVideoCodec } from '@/lib/player/hls-config';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { matchesPlayTarget } from '@/lib/player/more-sources';
import { clearSourceFailure } from '@/lib/player/source-cooldown';
import { SearchResult } from '@/lib/types';
import { generateCacheKey, globalCache } from '@/lib/unified-cache';
import { type VideoSourceFailureKind } from '@/lib/utils';
import { useAudioTracks } from '@/hooks/play/useAudioTracks';
import { usePlayKeyboardAndWakeLock } from '@/hooks/play/usePlayKeyboardAndWakeLock';
import {
  type TmdbSupplementDetail,
  usePlayMetadata,
} from '@/hooks/play/usePlayMetadata';
import { usePlayPersistence } from '@/hooks/play/usePlayPersistence';
import { formatSkipTime, useSkipConfig } from '@/hooks/play/useSkipConfig';
import { useSourceProbing } from '@/hooks/play/useSourceProbing';
import { isIOSPlatform, useCast } from '@/hooks/useCast';
import { useDoubanInfo } from '@/hooks/useDoubanInfo';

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
  VideoFitMode,
} from '@/components/player/types';
import type { SkipConfigPanelProps } from '@/components/SkipConfigPanel';
import Toast from '@/components/Toast';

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
  const [loadingStage, setLoadingStage] = useState<
    'searching' | 'preferring' | 'fetching' | 'ready'
  >('searching');
  const [loadingMessage, setLoadingMessage] = useState('正在搜索播放源...');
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
  // 集数相关
  const [currentEpisodeIndex, setCurrentEpisodeIndex] = useState(0);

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

  // 折叠状态（仅在 lg 及以上屏幕有效）
  const [isEpisodeSelectorCollapsed, setIsEpisodeSelectorCollapsed] =
    useState(false);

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
    deletePreviousPlayRecord,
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
    setCurrentEpisodeIndex,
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
      // 显示换源加载状态
      setVideoLoadingStage('sourceChanging');
      setIsVideoLoading(true);

      // 记录当前播放进度（仅在同一集数切换时恢复）
      const currentPlayTime = playerRef.current?.currentTime || 0;
      console.log('换源前当前播放时间:', currentPlayTime);

      // 清除前一个历史记录
      await deletePreviousPlayRecord(
        currentSourceRef.current,
        currentIdRef.current,
      );

      // 清除并设置下一个跳过片头片尾配置
      await migrateSkipConfig(
        currentSourceRef.current,
        currentIdRef.current,
        newSource,
        newId,
      );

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

  const {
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
    const fetchSourceDetail = async (
      source: string,
      id: string,
    ): Promise<SearchResult[]> => {
      try {
        // 播放地址必须是最新的：接口响应带 2 小时浏览器缓存，修复解析后旧地址仍会被用上。
        const detailResponse = await fetch(
          `/api/detail?source=${source}&id=${id}`,
          { cache: 'no-store' },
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
          { cache: 'no-store' },
        );
        if (!response.ok) {
          throw new Error('搜索失败');
        }
        const data = await response.json();

        // 处理搜索结果，根据规则过滤
        const results = data.results.filter((result: SearchResult) =>
          matchesPlayTarget(result, {
            title: videoTitleRef.current,
            year: videoYearRef.current,
            searchType,
          }),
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
    startPlaybackVisualWatchdog();
    if (currentSourceRef.current) {
      clearSourceFailure(currentSourceRef.current);
    }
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

  const preloadedNextEpisodeUrlRef = useRef('');

  const handlePlayerTimeUpdate = (currentTime: number, duration: number) => {
    const player = playerRef.current;
    if (!player) return;
    const now = Date.now();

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
      moreSources={moreSources}
      onSearchMoreSources={() => void searchMoreSources()}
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
            className={`grid gap-4 transition-all duration-300 ease-in-out ${
              isEpisodeSelectorCollapsed
                ? 'grid-cols-1'
                : 'grid-cols-1 md:grid-cols-4'
            }`}
          >
            {/* 播放器 */}
            <div
              className={`transition-all duration-300 ease-in-out ${
                isEpisodeSelectorCollapsed ? 'col-span-1' : 'md:col-span-3'
              }`}
            >
              <div
                className='relative w-full max-h-[80dvh] rounded-xl border border-white/0 dark:border-white/30'
                style={{ aspectRatio: String(videoAspectRatio) }}
              >
                {videoUrl ? (
                  <DecoPlayer
                    ref={playerRef}
                    fill
                    videoFit={videoFit}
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
                  <div className='bg-black w-full h-full rounded-xl' />
                )}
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

            {/* 选集和换源 - 在桌面端显示，高度跟随 16:9 播放器，在 lg 及以上可折叠 */}
            <div
              className={`hidden md:block relative md:overflow-hidden transition-all duration-300 ease-in-out ${
                isEpisodeSelectorCollapsed
                  ? 'md:col-span-1 lg:hidden lg:opacity-0 lg:scale-95'
                  : 'md:col-span-1 lg:opacity-100 lg:scale-100'
              }`}
            >
              <div className='absolute inset-0'>{renderEpisodeSelector()}</div>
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
  const {
    resolvedDoubanId,
    resolvedTmdbId,
    tmdbEnabled,
    tmdbLoading,
    tmdbDetail,
    comments,
    recommends,
    detailLoading,
    commentsLoading,
    recommendsLoading,
    commentsTotal,
    mergedDetail,
    primarySummaryLabel,
    secondarySummary,
    showMetaLoading,
  } = usePlayMetadata({
    initialDoubanId,
    initialTmdbId,
    title,
    year,
    fallbackOverview,
  });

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
