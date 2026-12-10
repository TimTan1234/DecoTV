'use client';

import { Bookmark, Clock, Play, Search, Trash2, X } from 'lucide-react';
import { motion } from 'motion/react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';

import type { Favorite, PlayRecord } from '@/lib/db.client';
import {
  clearAllFavorites,
  clearAllPlayRecords,
  deleteFavorite,
  deletePlayRecord,
  getAllFavorites,
  getAllPlayRecords,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import { INFUSE_FADE_TRANSITION, INFUSE_PILL_SPRING } from '@/lib/motion';
import { useModalVariant } from '@/hooks/useModalVariant';

import ExternalImage from '@/components/ExternalImage';
import PageLayout from '@/components/PageLayout';
import { Modal } from '@/components/ui/Modal';
import { buildVideoTargetUrl } from '@/components/video-card/helpers';
import VideoCard from '@/components/VideoCard';

type MeTab = 'favorites' | 'history';

interface FavoriteEntry {
  key: string;
  source: string;
  id: string;
  title: string;
  year: string;
  poster: string;
  episodes: number;
  source_name: string;
  currentEpisode?: number;
  search_title?: string;
  save_time: number;
  origin?: 'vod' | 'live';
}

interface HistoryEntry extends PlayRecord {
  key: string;
  source: string;
  id: string;
}

function parseStorageKey(key: string): { source: string; id: string } {
  const plusIndex = key.indexOf('+');
  if (plusIndex === -1) return { source: key, id: '' };
  return {
    source: key.slice(0, plusIndex),
    id: key.slice(plusIndex + 1),
  };
}

function isPlayableHistoryKey(key: string): boolean {
  if (key.startsWith('private:progress:')) return false;
  const { source, id } = parseStorageKey(key);
  return Boolean(source && id) && !source.startsWith('private-progress:');
}

function getProgress(record: PlayRecord): number {
  if (!record.total_time || record.total_time <= 0) return 0;
  return Math.min(
    100,
    Math.max(0, (record.play_time / record.total_time) * 100),
  );
}

function formatWatchedAt(timestamp: number): string {
  if (!timestamp) return '';
  const diffMs = Math.max(0, Date.now() - timestamp);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} 小时前`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays} 天前`;
  const date = new Date(timestamp);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function MePageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const modalVariant = useModalVariant();

  const tabParam = searchParams.get('tab');
  const activeTab: MeTab = tabParam === 'history' ? 'history' : 'favorites';

  const [favorites, setFavorites] = useState<FavoriteEntry[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterText, setFilterText] = useState('');
  const [confirmClearTarget, setConfirmClearTarget] = useState<MeTab | null>(
    null,
  );
  const [clearing, setClearing] = useState(false);

  const mapFavorites = useCallback(
    (
      allFavorites: Record<string, Favorite>,
      allRecords: Record<string, PlayRecord>,
    ): FavoriteEntry[] => {
      return Object.entries(allFavorites)
        .sort(([, a], [, b]) => b.save_time - a.save_time)
        .map(([key, fav]) => {
          const { source, id } = parseStorageKey(key);
          const record = allRecords[key];
          return {
            key,
            source,
            id,
            title: fav.title,
            year: fav.year,
            poster: fav.cover,
            episodes: fav.total_episodes,
            source_name: fav.source_name,
            currentEpisode: record?.index,
            search_title: fav.search_title,
            save_time: fav.save_time,
            origin: fav.origin,
          };
        });
    },
    [],
  );

  const mapHistory = useCallback(
    (allRecords: Record<string, PlayRecord>): HistoryEntry[] => {
      return Object.entries(allRecords)
        .filter(([key]) => isPlayableHistoryKey(key))
        .map(([key, record]) => {
          const { source, id } = parseStorageKey(key);
          return {
            ...record,
            key,
            source,
            id,
          };
        })
        .sort((a, b) => b.save_time - a.save_time);
    },
    [],
  );

  useEffect(() => {
    let active = true;

    const loadAll = async () => {
      setLoading(true);
      try {
        const [allFavs, allRecs] = await Promise.all([
          getAllFavorites(),
          getAllPlayRecords(),
        ]);
        if (!active) return;
        setFavorites(mapFavorites(allFavs, allRecs));
        setHistory(mapHistory(allRecs));
      } catch {
        if (!active) return;
        setFavorites([]);
        setHistory([]);
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadAll();

    const unsubFav = subscribeToDataUpdates<Record<string, Favorite>>(
      'favoritesUpdated',
      async (newFavorites) => {
        const allRecs = await getAllPlayRecords().catch(() => ({}));
        setFavorites(mapFavorites(newFavorites, allRecs));
      },
    );

    const unsubRec = subscribeToDataUpdates<Record<string, PlayRecord>>(
      'playRecordsUpdated',
      (newRecords) => {
        setHistory(mapHistory(newRecords));
      },
    );

    return () => {
      active = false;
      unsubFav();
      unsubRec();
    };
  }, [mapFavorites, mapHistory]);

  const handleSwitchTab = useCallback(
    (nextTab: MeTab) => {
      if (nextTab === activeTab) return;
      router.replace(`/me?tab=${nextTab}`, { scroll: false });
    },
    [activeTab, router],
  );

  const normalizedFilter = filterText.trim().toLowerCase();

  const filteredFavorites = useMemo(() => {
    if (!normalizedFilter) return favorites;
    return favorites.filter((item) =>
      item.title.toLowerCase().includes(normalizedFilter),
    );
  }, [favorites, normalizedFilter]);

  const filteredHistory = useMemo(() => {
    if (!normalizedFilter) return history;
    return history.filter((item) =>
      item.title.toLowerCase().includes(normalizedFilter),
    );
  }, [history, normalizedFilter]);

  const handleConfirmClear = async () => {
    if (!confirmClearTarget) return;
    setClearing(true);
    try {
      if (confirmClearTarget === 'favorites') {
        await clearAllFavorites();
        setFavorites([]);
      } else {
        await clearAllPlayRecords();
        setHistory([]);
      }
      setConfirmClearTarget(null);
    } finally {
      setClearing(false);
    }
  };

  const currentCount =
    activeTab === 'favorites' ? favorites.length : history.length;

  return (
    <PageLayout activePath='/me'>
      <div className='mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8 pt-6 pb-12'>
        {/* 顶部标题 + Segmented 切换 + 筛选与清空 */}
        <div className='mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'>
          <div className='flex flex-wrap items-center gap-3'>
            <div
              role='tablist'
              aria-label='我的片单分类'
              className='inline-flex rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 backdrop-blur-md'
            >
              <button
                type='button'
                role='tab'
                aria-selected={activeTab === 'favorites'}
                onClick={() => handleSwitchTab('favorites')}
                className={`relative inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${
                  activeTab === 'favorites'
                    ? 'text-[var(--action-ink)] font-semibold'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {activeTab === 'favorites' && (
                  <motion.span
                    layoutId='me-tab-active-pill'
                    transition={INFUSE_PILL_SPRING}
                    aria-hidden='true'
                    className='pointer-events-none absolute inset-0 rounded-full bg-[var(--action)]'
                  />
                )}
                <Bookmark
                  className='relative z-10 h-3.5 w-3.5'
                  aria-hidden='true'
                />
                <span className='relative z-10'>收藏夹</span>
                <span className='relative z-10 tabular-nums text-xs opacity-75'>
                  {favorites.length}
                </span>
              </button>
              <button
                type='button'
                role='tab'
                aria-selected={activeTab === 'history'}
                onClick={() => handleSwitchTab('history')}
                className={`relative inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${
                  activeTab === 'history'
                    ? 'text-[var(--action-ink)] font-semibold'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {activeTab === 'history' && (
                  <motion.span
                    layoutId='me-tab-active-pill'
                    transition={INFUSE_PILL_SPRING}
                    aria-hidden='true'
                    className='pointer-events-none absolute inset-0 rounded-full bg-[var(--action)]'
                  />
                )}
                <Clock
                  className='relative z-10 h-3.5 w-3.5'
                  aria-hidden='true'
                />
                <span className='relative z-10'>观看历史</span>
                <span className='relative z-10 tabular-nums text-xs opacity-75'>
                  {history.length}
                </span>
              </button>
            </div>
          </div>

          <div className='flex items-center gap-2.5'>
            <div className='relative flex-1 sm:w-56 sm:flex-initial'>
              <Search
                className='pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]'
                aria-hidden='true'
              />
              <input
                type='search'
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder='按片名过滤...'
                aria-label='按片名过滤'
                className='h-9 w-full rounded-full border border-[var(--border-subtle)] bg-white/[0.05] pl-8 pr-8 text-xs sm:text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
              />
              {filterText && (
                <button
                  type='button'
                  aria-label='清除筛选'
                  onClick={() => setFilterText('')}
                  className='absolute top-1/2 right-2.5 -translate-y-1/2 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                >
                  <X className='h-3.5 w-3.5' aria-hidden='true' />
                </button>
              )}
            </div>

            {currentCount > 0 && (
              <button
                type='button'
                onClick={() => setConfirmClearTarget(activeTab)}
                className='inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-white/[0.04] px-3.5 text-xs sm:text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-300'
              >
                <Trash2 className='h-3.5 w-3.5' aria-hidden='true' />
                <span>清空</span>
              </button>
            )}
          </div>
        </div>

        {/* 内容区 */}
        {loading ? (
          <div className='grid grid-cols-3 gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6'>
            {Array.from({ length: 12 }).map((_, index) => (
              <div key={index}>
                <div className='aspect-2/3 w-full rounded-xl image-placeholder-shimmer' />
                <div className='mt-2 h-4 w-3/4 rounded bg-white/10' />
              </div>
            ))}
          </div>
        ) : (
          <motion.div
            key={activeTab}
            initial={{ opacity: 0.35 }}
            animate={{ opacity: 1 }}
            transition={INFUSE_FADE_TRANSITION}
          >
            {activeTab === 'favorites' ? (
              filteredFavorites.length === 0 ? (
                <EmptyState
                  icon={
                    <Bookmark className='h-7 w-7 text-[var(--ink-muted)]' />
                  }
                  title={filterText ? '没有匹配的收藏' : '还没有收藏任何影片'}
                  description={
                    filterText
                      ? '试试换个关键词筛选'
                      : '在首页或播放页点击收藏，方便下次快速找到'
                  }
                />
              ) : (
                <div className='grid grid-cols-3 gap-x-3 gap-y-6 sm:grid-cols-4 sm:gap-x-5 md:grid-cols-5 lg:grid-cols-6'>
                  {filteredFavorites.map((item) => (
                    <div key={item.key} className='group relative'>
                      <VideoCard
                        id={item.id}
                        source={item.source}
                        title={item.title}
                        poster={item.poster}
                        year={item.year}
                        episodes={item.episodes}
                        currentEpisode={item.currentEpisode}
                        source_name={item.source_name}
                        query={item.search_title}
                        origin={item.origin}
                        from={item.source === 'douban' ? 'douban' : 'search'}
                        type={item.episodes > 1 ? 'tv' : 'movie'}
                      />
                      <button
                        type='button'
                        aria-label={`取消收藏 ${item.title}`}
                        onClick={async (e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          await deleteFavorite(item.source, item.id);
                        }}
                        className='absolute top-2 right-2 z-30 inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-black/60 text-white/85 opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100 backdrop-blur-md transition-all hover:bg-black/85 hover:text-red-400'
                      >
                        <X className='h-3.5 w-3.5' aria-hidden='true' />
                      </button>
                    </div>
                  ))}
                </div>
              )
            ) : filteredHistory.length === 0 ? (
              <EmptyState
                icon={<Clock className='h-7 w-7 text-[var(--ink-muted)]' />}
                title={filterText ? '没有匹配的观看记录' : '还没有观看历史'}
                description={
                  filterText
                    ? '试试换个关键词筛选'
                    : '开始观看影片后，这里会自动记录进度'
                }
              />
            ) : (
              <div className='grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3'>
                {filteredHistory.map((record) => {
                  const progress = getProgress(record);
                  const href =
                    buildVideoTargetUrl({
                      origin: 'vod',
                      from: 'playrecord',
                      source: record.source,
                      id: record.id,
                      title: record.title,
                      year: record.year,
                      isAggregate: false,
                      query: record.search_title || '',
                      searchType: record.total_episodes > 1 ? 'tv' : 'movie',
                    }) || '#';

                  return (
                    <div
                      key={record.key}
                      className='group relative overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-colors hover:border-[var(--border-strong)]'
                    >
                      <Link href={href} className='flex gap-3.5 p-3'>
                        <div className='relative aspect-2/3 w-20 shrink-0 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-black/40'>
                          <ExternalImage
                            src={record.cover}
                            alt={record.title}
                            fill
                            sizes='80px'
                            referrerPolicy='no-referrer'
                            className='object-cover'
                          />
                          <span
                            aria-hidden='true'
                            className='absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 transition-opacity group-hover:opacity-100'
                          >
                            <span className='flex h-8 w-8 items-center justify-center rounded-full bg-[var(--action)] text-[var(--action-ink)]'>
                              <Play className='h-3.5 w-3.5 fill-current ml-0.5' />
                            </span>
                          </span>
                        </div>

                        <div className='flex min-w-0 flex-1 flex-col justify-between py-0.5 pr-8'>
                          <div>
                            <h3 className='truncate text-sm sm:text-[15px] font-semibold text-[var(--ink-primary)]'>
                              {record.title}
                            </h3>
                            <div className='mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-[var(--ink-secondary)]'>
                              <span>
                                {record.total_episodes > 1
                                  ? `已看至第 ${record.index} 集 / 共 ${record.total_episodes} 集`
                                  : '电影'}
                              </span>
                              {record.source_name && (
                                <>
                                  <span className='text-white/20'>·</span>
                                  <span className='truncate text-[var(--ink-muted)]'>
                                    {record.source_name}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className='space-y-1.5 pt-2'>
                            <div className='h-1 w-full overflow-hidden rounded-full bg-[var(--accent-soft)]'>
                              <div
                                className='h-full rounded-full bg-[var(--accent)]'
                                style={{ width: `${progress}%` }}
                              />
                            </div>
                            <div className='flex items-center justify-between text-[11px] tabular-nums text-[var(--ink-muted)]'>
                              <span>{Math.round(progress)}%</span>
                              <span>{formatWatchedAt(record.save_time)}</span>
                            </div>
                          </div>
                        </div>
                      </Link>

                      <button
                        type='button'
                        aria-label={`删除 ${record.title} 观看历史`}
                        onClick={async (e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          await deletePlayRecord(record.source, record.id);
                        }}
                        className='absolute top-2.5 right-2.5 inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-muted)] opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100 transition-all hover:bg-white/10 hover:text-red-400'
                      >
                        <X className='h-3.5 w-3.5' aria-hidden='true' />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </motion.div>
        )}
      </div>

      {/* 清空二次确认弹窗 */}
      <Modal
        open={confirmClearTarget !== null}
        onClose={() => setConfirmClearTarget(null)}
        variant={modalVariant}
        title={
          confirmClearTarget === 'favorites' ? '清空收藏夹' : '清空观看历史'
        }
        className='md:w-[min(24rem,calc(100vw-2rem))]'
      >
        <div className='space-y-5'>
          <p className='text-sm leading-relaxed text-[var(--ink-secondary)]'>
            {confirmClearTarget === 'favorites'
              ? '确定要清空全部收藏夹吗？此操作不可撤销。'
              : '确定要清空全部观看历史吗？此操作不可撤销。'}
          </p>
          <div className='flex gap-2.5'>
            <button
              type='button'
              onClick={() => setConfirmClearTarget(null)}
              disabled={clearing}
              className='flex-1 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] py-2.5 text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-50'
            >
              取消
            </button>
            <button
              type='button'
              onClick={() => void handleConfirmClear()}
              disabled={clearing}
              className='btn-action flex-1 py-2.5 text-sm disabled:opacity-50'
            >
              {clearing ? '清空中...' : '确认清空'}
            </button>
          </div>
        </div>
      </Modal>
    </PageLayout>
  );
}

function EmptyState({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className='flex flex-col items-center justify-center rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-16 text-center'>
      <div className='mb-3 flex h-14 w-14 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-white/[0.04]'>
        {icon}
      </div>
      <h3 className='text-base font-semibold text-[var(--ink-primary)]'>
        {title}
      </h3>
      <p className='mt-1.5 text-xs sm:text-sm text-[var(--ink-muted)]'>
        {description}
      </p>
    </div>
  );
}

export default function MePage() {
  return (
    <Suspense>
      <MePageClient />
    </Suspense>
  );
}
