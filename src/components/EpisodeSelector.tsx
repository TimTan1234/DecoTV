import {
  ArrowDownNarrowWide,
  Gauge,
  RefreshCw,
  Search,
  Wifi,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  comparePlaybackMetrics,
  getPlaybackEvidenceTier,
  hasMeasuredMediaThroughput,
  isVerifiedPlaybackResult,
} from '@/lib/player/source-ranking';
import { SearchResult } from '@/lib/types';
import { type VideoSourceTestResult } from '@/lib/utils';

import ExternalImage from '@/components/ExternalImage';

// 定义视频信息类型
type VideoInfo = VideoSourceTestResult;
type SourceSortMode = 'default' | 'latency';

interface SourceSortItem {
  source: SearchResult;
  sourceKey: string;
  originalIndex: number;
  isCurrentSource: boolean;
  isTesting: boolean;
  videoInfo?: VideoInfo;
}

function hasMeasuredResult(videoInfo?: VideoInfo) {
  return Boolean(
    videoInfo && !videoInfo.hasError && getPlaybackEvidenceTier(videoInfo) < 4,
  );
}

function getLatencySortBucket(
  videoInfo: VideoInfo | undefined,
  isTesting: boolean,
) {
  if (videoInfo) return getPlaybackEvidenceTier(videoInfo);
  return isTesting ? 4 : 3;
}

function compareDefaultSourceOrder(a: SourceSortItem, b: SourceSortItem) {
  if (a.isCurrentSource && !b.isCurrentSource) return -1;
  if (!a.isCurrentSource && b.isCurrentSource) return 1;
  return a.originalIndex - b.originalIndex;
}

function compareLatencyMetrics(a: SourceSortItem, b: SourceSortItem) {
  const metricsDifference = comparePlaybackMetrics(a.videoInfo, b.videoInfo);
  if (metricsDifference !== 0) return metricsDifference;

  if (a.isCurrentSource && !b.isCurrentSource) return -1;
  if (!a.isCurrentSource && b.isCurrentSource) return 1;

  return a.originalIndex - b.originalIndex;
}

function compareLatencySourceOrder(a: SourceSortItem, b: SourceSortItem) {
  const bucketDiff =
    getLatencySortBucket(a.videoInfo, a.isTesting) -
    getLatencySortBucket(b.videoInfo, b.isTesting);
  if (bucketDiff !== 0) return bucketDiff;

  if (hasMeasuredResult(a.videoInfo) && hasMeasuredResult(b.videoInfo)) {
    return compareLatencyMetrics(a, b);
  }

  if (a.isCurrentSource && !b.isCurrentSource) return -1;
  if (!a.isCurrentSource && b.isCurrentSource) return 1;

  return a.originalIndex - b.originalIndex;
}

function formatResponseTime(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return '未测得';
  return `${Math.round(ms)}ms`;
}

function getLatencyTextClassName(pingTime: number) {
  if (pingTime <= 800) return 'text-emerald-300';
  if (pingTime <= 2500) return 'text-amber-300';
  return 'text-red-400';
}

function getSpeedTextClassName(speedKBps?: number) {
  if (!speedKBps || !Number.isFinite(speedKBps) || speedKBps <= 0) {
    return 'text-[var(--ink-muted)]';
  }
  if (speedKBps >= 2048) return 'text-emerald-300';
  if (speedKBps >= 512) return 'text-[var(--ink-secondary)]';
  return 'text-amber-300';
}

interface EpisodeSelectorProps {
  /** 总集数 */
  totalEpisodes: number;
  /** 剧集标题 */
  episodes_titles: string[];
  /** 每页显示多少集，默认 50 */
  episodesPerPage?: number;
  /** 当前选中的集数（1 开始） */
  value?: number;
  /** 用户点击选集后的回调 */
  onChange?: (episodeNumber: number) => void;
  /** 换源相关 */
  onSourceChange?: (source: string, id: string, title: string) => void;
  currentSource?: string;
  currentId?: string;
  videoTitle?: string;
  videoYear?: string;
  availableSources?: SearchResult[];
  sourceSearchLoading?: boolean;
  sourceSearchError?: string | null;
  /** 当前集各播放源的统一测速结果 */
  sourceVideoInfoMap?: Map<string, VideoInfo>;
  /** 正在测速的播放源 key */
  sourceTestingKeys?: Set<string>;
  /** 自动/手动测速进度 */
  sourceProbeProgress?: {
    running: boolean;
    mode: 'idle' | 'auto' | 'manual';
    done: number;
    total: number;
  };
  /** 手动重新测速全部源 */
  onManualSpeedTest?: () => void | Promise<void>;
  /** 「搜索更多源」（候选源扩大搜索）状态与回调 */
  moreSources?: {
    state: 'idle' | 'searching' | 'done' | 'error';
    added: number;
  };
  onSearchMoreSources?: () => void;
  /** 初始显示的标签页，未指定时多集默认选集、单集默认换源 */
  initialTab?: 'episodes' | 'sources';
}

/**
 * 选集组件，支持分页、自动滚动聚焦当前分页标签，以及换源功能。
 */
const EpisodeSelector: React.FC<EpisodeSelectorProps> = ({
  totalEpisodes,
  episodes_titles,
  episodesPerPage = 50,
  value = 1,
  onChange,
  onSourceChange,
  currentSource,
  currentId,
  videoTitle,
  availableSources = [],
  sourceSearchLoading = false,
  sourceSearchError = null,
  sourceVideoInfoMap = new Map(),
  sourceTestingKeys = new Set(),
  sourceProbeProgress = {
    running: false,
    mode: 'idle',
    done: 0,
    total: 0,
  },
  onManualSpeedTest,
  moreSources = { state: 'idle', added: 0 },
  onSearchMoreSources,
  initialTab,
}) => {
  const router = useRouter();
  const pageCount = Math.ceil(totalEpisodes / episodesPerPage);

  const [sourceSortMode, setSourceSortMode] =
    useState<SourceSortMode>('default');

  // 主要的 tab 状态：'episodes' 或 'sources'
  // 当只有一集时默认展示 "换源"，并隐藏 "选集" 标签
  const [activeTab, setActiveTab] = useState<'episodes' | 'sources'>(
    initialTab ?? (totalEpisodes > 1 ? 'episodes' : 'sources'),
  );

  // 当前分页索引（0 开始）
  const initialPage = Math.floor((value - 1) / episodesPerPage);
  const [currentPage, setCurrentPage] = useState<number>(initialPage);

  // 是否倒序显示
  const [descending, setDescending] = useState<boolean>(false);

  // 根据 descending 状态计算实际显示的分页索引
  const displayPage = useMemo(() => {
    if (descending) {
      return pageCount - 1 - currentPage;
    }
    return currentPage;
  }, [currentPage, descending, pageCount]);

  const getSourceKey = useCallback((source: SearchResult) => {
    return `${source.source}-${source.id}`;
  }, []);

  const sourceListSignature = useMemo(
    () => availableSources.map((source) => getSourceKey(source)).join('|'),
    [availableSources, getSourceKey],
  );
  const autoSortScopeRef = useRef('');

  useEffect(() => {
    setSourceSortMode('default');
    autoSortScopeRef.current = '';
  }, [sourceListSignature, value]);

  const handleManualSpeedTest = useCallback(async () => {
    if (availableSources.length === 0 || sourceProbeProgress.running) return;
    setSourceSortMode('latency');
    await onManualSpeedTest?.();
  }, [availableSources.length, onManualSpeedTest, sourceProbeProgress.running]);

  // 升序分页标签
  const categoriesAsc = useMemo(() => {
    return Array.from({ length: pageCount }, (_, i) => {
      const start = i * episodesPerPage + 1;
      const end = Math.min(start + episodesPerPage - 1, totalEpisodes);
      return { start, end };
    });
  }, [pageCount, episodesPerPage, totalEpisodes]);

  // 根据 descending 状态决定分页标签的排序和内容
  const categories = useMemo(() => {
    if (descending) {
      // 倒序时，label 也倒序显示
      return [...categoriesAsc]
        .reverse()
        .map(({ start, end }) => `${end}-${start}`);
    }
    return categoriesAsc.map(({ start, end }) => `${start}-${end}`);
  }, [categoriesAsc, descending]);

  const categoryContainerRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // 添加鼠标悬停状态管理
  const [isCategoryHovered, setIsCategoryHovered] = useState(false);

  // 阻止页面竖向滚动
  const preventPageScroll = useCallback(
    (e: WheelEvent) => {
      if (isCategoryHovered) {
        e.preventDefault();
      }
    },
    [isCategoryHovered],
  );

  // 处理滚轮事件，实现横向滚动
  const handleWheel = useCallback(
    (e: WheelEvent) => {
      if (isCategoryHovered && categoryContainerRef.current) {
        e.preventDefault(); // 阻止默认的竖向滚动

        const container = categoryContainerRef.current;
        const scrollAmount = e.deltaY * 2; // 调整滚动速度

        // 根据滚轮方向进行横向滚动
        container.scrollBy({
          left: scrollAmount,
          behavior: 'smooth',
        });
      }
    },
    [isCategoryHovered],
  );

  // 添加全局wheel事件监听器
  useEffect(() => {
    if (isCategoryHovered) {
      // 鼠标悬停时阻止页面滚动
      document.addEventListener('wheel', preventPageScroll, { passive: false });
      document.addEventListener('wheel', handleWheel, { passive: false });
    } else {
      // 鼠标离开时恢复页面滚动
      document.removeEventListener('wheel', preventPageScroll);
      document.removeEventListener('wheel', handleWheel);
    }

    return () => {
      document.removeEventListener('wheel', preventPageScroll);
      document.removeEventListener('wheel', handleWheel);
    };
  }, [isCategoryHovered, preventPageScroll, handleWheel]);

  // 当分页切换时，将激活的分页标签滚动到视口中间
  useEffect(() => {
    const btn = buttonRefs.current[displayPage];
    const container = categoryContainerRef.current;
    if (btn && container) {
      // 手动计算滚动位置，只滚动分页标签容器
      const containerRect = container.getBoundingClientRect();
      const btnRect = btn.getBoundingClientRect();
      const scrollLeft = container.scrollLeft;

      // 计算按钮相对于容器的位置
      const btnLeft = btnRect.left - containerRect.left + scrollLeft;
      const btnWidth = btnRect.width;
      const containerWidth = containerRect.width;

      // 计算目标滚动位置，使按钮居中
      const targetScrollLeft = btnLeft - (containerWidth - btnWidth) / 2;

      // 平滑滚动到目标位置
      container.scrollTo({
        left: targetScrollLeft,
        behavior: 'smooth',
      });
    }
  }, [displayPage, pageCount]);

  // 处理换源tab点击，只在点击时才搜索
  const handleSourceTabClick = () => {
    setActiveTab('sources');
  };

  const handleCategoryClick = useCallback(
    (index: number) => {
      if (descending) {
        // 在倒序时，需要将显示索引转换为实际索引
        setCurrentPage(pageCount - 1 - index);
      } else {
        setCurrentPage(index);
      }
    },
    [descending, pageCount],
  );

  const handleEpisodeClick = useCallback(
    (episodeNumber: number) => {
      onChange?.(episodeNumber);
    },
    [onChange],
  );

  const handleSourceClick = useCallback(
    (source: SearchResult) => {
      onSourceChange?.(source.source, source.id, source.title);
    },
    [onSourceChange],
  );

  const currentStart = currentPage * episodesPerPage + 1;
  const currentEnd = Math.min(
    currentStart + episodesPerPage - 1,
    totalEpisodes,
  );

  const sourceItems = useMemo<SourceSortItem[]>(
    () =>
      availableSources.map((source, originalIndex) => {
        const sourceKey = getSourceKey(source);
        return {
          source,
          sourceKey,
          originalIndex,
          isCurrentSource:
            source.source?.toString() === currentSource?.toString() &&
            source.id?.toString() === currentId?.toString(),
          isTesting: sourceTestingKeys.has(sourceKey),
          videoInfo: sourceVideoInfoMap.get(sourceKey),
        };
      }),
    [
      availableSources,
      currentId,
      currentSource,
      getSourceKey,
      sourceTestingKeys,
      sourceVideoInfoMap,
    ],
  );

  const rankedLatencyItems = useMemo(
    () =>
      sourceItems
        .filter((item) => isVerifiedPlaybackResult(item.videoInfo))
        .sort(compareLatencyMetrics),
    [sourceItems],
  );

  const latencyRankBySourceKey = useMemo(() => {
    const ranks = new Map<string, number>();
    rankedLatencyItems.forEach((item, index) => {
      ranks.set(item.sourceKey, index + 1);
    });
    return ranks;
  }, [rankedLatencyItems]);

  const bestPlaybackItem = rankedLatencyItems[0] || null;

  useEffect(() => {
    const scopeKey = `${value}|${sourceListSignature}`;
    if (
      rankedLatencyItems.length > 0 &&
      autoSortScopeRef.current !== scopeKey
    ) {
      autoSortScopeRef.current = scopeKey;
      setSourceSortMode('latency');
    }
  }, [rankedLatencyItems.length, sourceListSignature, value]);

  const testedSourceCount = useMemo(
    () => sourceItems.filter((item) => Boolean(item.videoInfo)).length,
    [sourceItems],
  );

  const failedSourceCount = useMemo(
    () => sourceItems.filter((item) => item.videoInfo?.hasError).length,
    [sourceItems],
  );

  const connectedSourceCount = useMemo(
    () =>
      sourceItems.filter(
        (item) =>
          item.videoInfo &&
          !item.videoInfo.hasError &&
          item.videoInfo.failureKind !== 'resolver' &&
          item.videoInfo.failureKind !== 'timeout' &&
          !(
            item.videoInfo.failureKind === 'manifest' &&
            !item.videoInfo.playable
          ) &&
          (item.videoInfo.status === 'partial' || item.videoInfo.pingTime > 0),
      ).length,
    [sourceItems],
  );

  const pendingSourceCount = useMemo(
    () =>
      sourceItems.filter(
        (item) =>
          item.videoInfo &&
          !item.videoInfo.hasError &&
          item.videoInfo.status === 'partial' &&
          (item.videoInfo.failureKind === 'resolver' ||
            item.videoInfo.failureKind === 'timeout' ||
            (item.videoInfo.failureKind === 'manifest' &&
              !item.videoInfo.playable)),
      ).length,
    [sourceItems],
  );

  const displaySourceItems = useMemo(() => {
    const items = [...sourceItems];
    items.sort(
      sourceSortMode === 'latency'
        ? compareLatencySourceOrder
        : compareDefaultSourceOrder,
    );
    return items;
  }, [sourceItems, sourceSortMode]);

  const moreSourcesLabel = (() => {
    if (moreSources.state === 'searching') return '正在搜索更多源…';
    if (moreSources.state === 'error') return '搜索失败，点击重试';
    if (moreSources.state === 'done') {
      return moreSources.added > 0
        ? `新增 ${moreSources.added} 个源`
        : '候选源中没有找到这部剧';
    }
    return '搜索更多源';
  })();

  const sourceSortStatusText = (() => {
    if (sourceProbeProgress.running) {
      const label =
        sourceProbeProgress.mode === 'manual' ? '手动测速中' : '自动测速中';
      return `${label} ${sourceProbeProgress.done}/${sourceProbeProgress.total}`;
    }

    if (sourceSortMode === 'latency') {
      if (bestPlaybackItem?.videoInfo) {
        const startupText =
          typeof bestPlaybackItem.videoInfo.startupTimeMs === 'number'
            ? `延迟 ${formatResponseTime(
                bestPlaybackItem.videoInfo.startupTimeMs,
              )}`
            : `响应 ${formatResponseTime(bestPlaybackItem.videoInfo.pingTime)}`;
        const speedText =
          bestPlaybackItem.videoInfo.loadSpeed !== '未知'
            ? ` · 速度 ${bestPlaybackItem.videoInfo.loadSpeed}`
            : '';
        return `最佳播放源 ${startupText}${speedText} · ${bestPlaybackItem.source.source_name}`;
      }
      if (connectedSourceCount > 0) {
        return failedSourceCount > 0
          ? `已连通 ${connectedSourceCount} 个源，部分源未完成分片测速`
          : `已连通 ${connectedSourceCount} 个源，等待分片测速`;
      }

      if (pendingSourceCount > 0) {
        return `${pendingSourceCount} 个源待播放验证`;
      }

      return failedSourceCount > 0
        ? '测速完成，暂无可播放媒体样本'
        : '等待首播数据';
    }

    if (
      sourceProbeProgress.total > 0 &&
      sourceProbeProgress.done >= sourceProbeProgress.total
    ) {
      return `已测速 ${testedSourceCount}/${availableSources.length}`;
    }

    return '正在自动测速，完成后按首播质量排序';
  })();

  const getSourceStatusBadge = (
    videoInfo: VideoInfo | undefined,
    isTesting: boolean,
  ) => {
    if (isTesting) {
      return {
        label: '检测中',
        className: 'text-[var(--ink-secondary)]',
      };
    }

    if (!videoInfo) return null;

    if (videoInfo.hasError) {
      return {
        label: '检测失败',
        className: 'text-red-400',
      };
    }

    if (videoInfo.status === 'partial') {
      if (videoInfo.failureKind === 'resolver') {
        return {
          label: '待解析',
          className: 'text-amber-300',
        };
      }

      if (videoInfo.failureKind === 'timeout') {
        return {
          label: '待验证',
          className: 'text-amber-300',
        };
      }

      if (videoInfo.failureKind === 'manifest' && !videoInfo.playable) {
        return {
          label: '待验证',
          className: 'text-amber-300',
        };
      }
    }

    if (videoInfo.quality && videoInfo.quality !== '未知') {
      return {
        label: videoInfo.quality,
        className: 'text-[var(--ink-primary)]',
      };
    }

    if (hasMeasuredMediaThroughput(videoInfo)) {
      return {
        label: '可播',
        className: 'text-emerald-300',
      };
    }

    if (videoInfo.status === 'partial' || videoInfo.pingTime > 0) {
      return {
        label: '已连通',
        className: 'text-[var(--ink-secondary)]',
      };
    }

    return null;
  };

  return (
    <div className='flex h-full flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 backdrop-blur-md'>
      {/* 顶部 Tab 切换 */}
      <div className='-mx-4 flex shrink-0 border-b border-[var(--border-subtle)]'>
        {totalEpisodes > 1 && (
          <button
            type='button'
            onClick={() => setActiveTab('episodes')}
            className={`relative flex-1 py-3 text-center text-sm font-medium transition-colors ${
              activeTab === 'episodes'
                ? 'text-[var(--ink-primary)] font-semibold'
                : 'text-[var(--ink-secondary)] hover:bg-white/[0.04] hover:text-[var(--ink-primary)]'
            }`}
          >
            选集
            {activeTab === 'episodes' && (
              <span className='absolute inset-x-6 bottom-0 h-0.5 rounded-full bg-[var(--action)]' />
            )}
          </button>
        )}
        <button
          type='button'
          onClick={handleSourceTabClick}
          className={`relative flex-1 py-3 text-center text-sm font-medium transition-colors ${
            activeTab === 'sources'
              ? 'text-[var(--ink-primary)] font-semibold'
              : 'text-[var(--ink-secondary)] hover:bg-white/[0.04] hover:text-[var(--ink-primary)]'
          }`}
        >
          换源
          {activeTab === 'sources' && (
            <span className='absolute inset-x-6 bottom-0 h-0.5 rounded-full bg-[var(--action)]' />
          )}
        </button>
      </div>

      {/* 选集 Tab 内容 */}
      {activeTab === 'episodes' && (
        <>
          {/* 分段标签 + 排序 */}
          <div className='-mx-4 mb-3 flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-4'>
            <div
              className='flex-1 overflow-x-auto no-scrollbar'
              ref={categoryContainerRef}
              onMouseEnter={() => setIsCategoryHovered(true)}
              onMouseLeave={() => setIsCategoryHovered(false)}
            >
              <div className='flex min-w-max gap-1'>
                {categories.map((label, idx) => {
                  const isActive = idx === displayPage;
                  return (
                    <button
                      key={label}
                      type='button'
                      ref={(el) => {
                        buttonRefs.current[idx] = el;
                      }}
                      onClick={() => handleCategoryClick(idx)}
                      className={`relative shrink-0 whitespace-nowrap px-3 py-2.5 text-xs font-medium tabular-nums transition-colors ${
                        isActive
                          ? 'text-[var(--ink-primary)] font-semibold'
                          : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                      }`}
                    >
                      {label}
                      {isActive && (
                        <span className='absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-[var(--action)]' />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
            <button
              type='button'
              aria-label='切换集数正序或倒序'
              className='flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--ink-secondary)] transition-colors hover:bg-white/[0.08] hover:text-[var(--ink-primary)]'
              onClick={() => {
                setDescending((prev) => !prev);
              }}
            >
              <svg
                className='h-3.5 w-3.5'
                fill='none'
                stroke='currentColor'
                viewBox='0 0 24 24'
              >
                <path
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  strokeWidth='2'
                  d='M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4'
                />
              </svg>
            </button>
          </div>

          {/* 集数网格 */}
          <div className='flex flex-1 flex-wrap content-start gap-2 overflow-y-auto pb-4'>
            {(() => {
              const len = currentEnd - currentStart + 1;
              const episodes = Array.from({ length: len }, (_, i) =>
                descending ? currentEnd - i : currentStart + i,
              );
              return episodes;
            })().map((episodeNumber) => {
              const isActive = episodeNumber === value;
              return (
                <button
                  key={episodeNumber}
                  type='button'
                  onClick={() => handleEpisodeClick(episodeNumber - 1)}
                  className={`flex h-9 min-w-10 items-center justify-center whitespace-nowrap rounded-xl px-3 text-xs sm:text-sm font-medium tabular-nums transition-colors ${
                    isActive
                      ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                      : 'border border-[var(--border-subtle)] bg-white/[0.04] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:bg-white/[0.08] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  {(() => {
                    const title = episodes_titles?.[episodeNumber - 1];
                    if (!title) {
                      return episodeNumber;
                    }
                    const match = title.match(/(?:第)?(\d+)(?:集|话)/);
                    if (match) {
                      return match[1];
                    }
                    return title;
                  })()}
                </button>
              );
            })}
          </div>
        </>
      )}

      {/* 换源 Tab 内容 */}
      {activeTab === 'sources' && (
        <div className='mt-3 flex h-full min-h-0 flex-col'>
          {sourceSearchLoading && (
            <div className='flex items-center justify-center py-8'>
              <div className='h-6 w-6 animate-spin rounded-full border-2 border-white/15 border-t-[var(--accent)]' />
              <span className='ml-2 text-sm text-[var(--ink-secondary)]'>
                搜索中...
              </span>
            </div>
          )}

          {sourceSearchError && (
            <div className='flex items-center justify-center py-8'>
              <p className='text-center text-sm text-red-400'>
                {sourceSearchError}
              </p>
            </div>
          )}

          {!sourceSearchLoading &&
            !sourceSearchError &&
            availableSources.length === 0 && (
              <div className='flex items-center justify-center py-8'>
                <p className='text-sm text-[var(--ink-muted)]'>
                  暂无可用的换源
                </p>
              </div>
            )}

          {!sourceSearchLoading &&
            !sourceSearchError &&
            availableSources.length > 0 && (
              <>
                <div className='mb-3 rounded-xl border border-[var(--border-subtle)] bg-white/[0.04] p-2.5'>
                  <div className='flex flex-wrap items-center justify-between gap-2'>
                    <div className='flex min-w-0 items-center gap-2'>
                      <span className='inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-white/[0.05] text-[var(--ink-secondary)]'>
                        <Gauge className='h-3.5 w-3.5' />
                      </span>
                      <div className='min-w-0'>
                        <div className='whitespace-nowrap text-xs font-medium text-[var(--ink-primary)]'>
                          源检测
                        </div>
                        <div className='truncate tabular-nums text-[11px] text-[var(--ink-muted)]'>
                          第 {value} 集 · {availableSources.length} 个源
                        </div>
                      </div>
                    </div>
                    <div className='flex min-w-0 flex-wrap items-center gap-1.5'>
                      <button
                        type='button'
                        onClick={onSearchMoreSources}
                        disabled={
                          !onSearchMoreSources ||
                          moreSources.state === 'searching' ||
                          moreSources.state === 'done'
                        }
                        className='inline-flex h-7 max-w-full items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-45'
                        title={moreSourcesLabel}
                      >
                        <Search
                          className={`h-3 w-3 shrink-0 ${
                            moreSources.state === 'searching'
                              ? 'animate-pulse'
                              : ''
                          }`}
                        />
                        <span className='truncate'>{moreSourcesLabel}</span>
                      </button>
                      <button
                        type='button'
                        onClick={handleManualSpeedTest}
                        disabled={sourceProbeProgress.running}
                        className='inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-45'
                        title='手动重新检测全部播放源'
                      >
                        <RefreshCw
                          className={`h-3 w-3 shrink-0 ${
                            sourceProbeProgress.running ? 'animate-spin' : ''
                          }`}
                        />
                        <span className='whitespace-nowrap tabular-nums'>
                          {sourceProbeProgress.running
                            ? `${sourceProbeProgress.done}/${sourceProbeProgress.total}`
                            : '测速'}
                        </span>
                      </button>
                    </div>
                  </div>
                  <div className='mt-2 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2'>
                    <div className='inline-flex h-7 shrink-0 rounded-full border border-[var(--border-subtle)] bg-white/[0.04] p-0.5'>
                      <button
                        type='button'
                        onClick={() => setSourceSortMode('default')}
                        aria-pressed={sourceSortMode === 'default'}
                        className={`rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                          sourceSortMode === 'default'
                            ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                            : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        默认
                      </button>
                      <button
                        type='button'
                        onClick={() => setSourceSortMode('latency')}
                        aria-pressed={sourceSortMode === 'latency'}
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                          sourceSortMode === 'latency'
                            ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                            : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        <ArrowDownNarrowWide className='h-3 w-3' />
                        首播
                      </button>
                    </div>
                    <div
                      className='min-w-0 flex-1 truncate text-right tabular-nums text-[11px] text-[var(--ink-muted)]'
                      title={sourceSortStatusText}
                    >
                      {sourceSortStatusText}
                    </div>
                  </div>
                </div>
                <div className='flex-1 space-y-2 overflow-y-auto pb-6'>
                  {displaySourceItems.map((item) => {
                    const {
                      source,
                      sourceKey,
                      isCurrentSource,
                      isTesting,
                      videoInfo,
                    } = item;
                    const latencyRank = latencyRankBySourceKey.get(sourceKey);
                    const statusBadge = getSourceStatusBadge(
                      videoInfo,
                      isTesting,
                    );
                    return (
                      <div
                        key={sourceKey}
                        onClick={() =>
                          !isCurrentSource && handleSourceClick(source)
                        }
                        className={`relative flex items-start gap-3 rounded-xl border px-2.5 py-2.5 select-none transition-colors ${
                          isCurrentSource
                            ? 'border-[var(--border-strong)] bg-white/[0.1]'
                            : 'border-[var(--border-subtle)] bg-white/[0.02] hover:border-[var(--border-strong)] hover:bg-white/[0.06] cursor-pointer'
                        }`}
                      >
                        {/* 封面 */}
                        <div className='relative h-16 w-11 shrink-0 overflow-hidden rounded-lg bg-white/[0.06]'>
                          {source.episodes && source.episodes.length > 0 && (
                            <ExternalImage
                              src={source.poster || ''}
                              alt={source.title}
                              fill
                              className='object-cover'
                              loading='lazy'
                              decoding='async'
                              sizes='44px'
                            />
                          )}
                        </div>

                        {/* 信息区域 */}
                        <div className='flex h-16 min-w-0 flex-1 flex-col justify-between'>
                          <div className='flex items-center justify-between gap-2'>
                            <div className='flex min-w-0 flex-1 items-center gap-1.5'>
                              {sourceSortMode === 'latency' && latencyRank && (
                                <span className='inline-flex h-4 min-w-5 shrink-0 items-center justify-center rounded bg-white/[0.08] px-1 text-[10px] font-semibold tabular-nums text-[var(--ink-secondary)]'>
                                  #{latencyRank}
                                </span>
                              )}
                              <h3
                                className='truncate text-sm font-medium text-[var(--ink-primary)]'
                                title={source.title}
                              >
                                {source.title}
                              </h3>
                            </div>
                            {statusBadge && (
                              <span
                                className={`shrink-0 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2 py-0.5 text-[10px] font-medium tabular-nums ${statusBadge.className}`}
                              >
                                {statusBadge.label}
                              </span>
                            )}
                          </div>

                          <div className='flex items-center justify-between gap-2'>
                            <div className='flex min-w-0 items-center gap-1.5'>
                              <span className='max-w-[8.5rem] truncate rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)]'>
                                {source.source_name}
                              </span>
                              {isCurrentSource && (
                                <span className='shrink-0 rounded-full bg-[var(--action)] px-2 py-0.5 text-[10px] font-semibold text-[var(--action-ink)]'>
                                  当前
                                </span>
                              )}
                            </div>
                            {source.episodes.length > 1 && (
                              <span className='shrink-0 tabular-nums text-[11px] text-[var(--ink-muted)]'>
                                {source.episodes.length} 集
                              </span>
                            )}
                          </div>

                          <div className='flex items-center text-[11px] tabular-nums'>
                            {isTesting && !videoInfo?.fromCache ? (
                              <div className='flex items-center gap-1 text-[var(--ink-secondary)]'>
                                <Wifi className='h-3 w-3' />
                                正在测速...
                              </div>
                            ) : videoInfo ? (
                              !videoInfo.hasError ? (
                                <div className='flex min-w-0 flex-wrap items-center gap-x-2 text-[11px]'>
                                  {typeof videoInfo.startupTimeMs ===
                                  'number' ? (
                                    <span
                                      className={getLatencyTextClassName(
                                        videoInfo.startupTimeMs,
                                      )}
                                    >
                                      延迟{' '}
                                      {formatResponseTime(
                                        videoInfo.startupTimeMs,
                                      )}
                                    </span>
                                  ) : videoInfo.pingTime > 0 ? (
                                    <span
                                      className={getLatencyTextClassName(
                                        videoInfo.pingTime,
                                      )}
                                    >
                                      响应{' '}
                                      {formatResponseTime(videoInfo.pingTime)}
                                    </span>
                                  ) : null}
                                  {videoInfo.loadSpeed !== '未知' ? (
                                    <span
                                      className={getSpeedTextClassName(
                                        videoInfo.speedKBps,
                                      )}
                                    >
                                      {videoInfo.loadSpeed}
                                      {videoInfo.fromCache ? (
                                        <span className='ml-1 text-[10px] text-[var(--ink-muted)]'>
                                          缓存
                                        </span>
                                      ) : null}
                                    </span>
                                  ) : videoInfo.message &&
                                    (videoInfo.failureKind === 'resolver' ||
                                      videoInfo.failureKind === 'timeout' ||
                                      (videoInfo.failureKind === 'manifest' &&
                                        !videoInfo.playable) ||
                                      !videoInfo.pingTime) ? (
                                    <span
                                      className='truncate text-amber-300'
                                      title={videoInfo.message}
                                    >
                                      {videoInfo.message}
                                    </span>
                                  ) : (
                                    <span className='text-[var(--ink-secondary)]'>
                                      已连通，待分片测速
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <span
                                  className='truncate text-red-400'
                                  title={videoInfo.message || '检测失败'}
                                >
                                  {videoInfo.message || '检测失败'}
                                </span>
                              )
                            ) : (
                              <span className='text-[var(--ink-muted)]'>
                                待测速
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  <div className='mt-auto shrink-0 border-t border-[var(--border-subtle)] pt-2'>
                    <button
                      type='button'
                      onClick={() => {
                        if (videoTitle) {
                          router.push(
                            `/search?q=${encodeURIComponent(videoTitle)}`,
                          );
                        }
                      }}
                      className='w-full py-2 text-center text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]'
                    >
                      影片匹配有误？点击去搜索
                    </button>
                  </div>
                </div>
              </>
            )}
        </div>
      )}
    </div>
  );
};

export default EpisodeSelector;
