'use client';

import { ChevronRight, Play, X } from 'lucide-react';
import { motion } from 'motion/react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { PlayRecord } from '@/lib/db.client';
import {
  clearAllPlayRecords,
  deletePlayRecord,
  getAllPlayRecords,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import { INFUSE_SPRING, INFUSE_TAP_SCALE } from '@/lib/motion';

import ExternalImage from '@/components/ExternalImage';
import ScrollableRow from '@/components/ScrollableRow';
import { buildVideoTargetUrl } from '@/components/video-card/helpers';

interface ContinueWatchingProps {
  className?: string;
}

interface SpotlightBackdrop {
  backdrop: string;
  overview: string;
}

function isPlayableHistoryKey(key: string): boolean {
  if (key.startsWith('private:progress:')) {
    return false;
  }

  const [source, id] = key.split('+');
  return Boolean(source && id) && !source.startsWith('private-progress:');
}

function getProgress(record: PlayRecord): number {
  if (!record.total_time || record.total_time <= 0) {
    return 0;
  }
  return Math.min(
    100,
    Math.max(0, (record.play_time / record.total_time) * 100),
  );
}

function formatRemaining(record: PlayRecord): string {
  if (!record.total_time || record.total_time <= 0) return '';
  const remainingSec = Math.max(0, record.total_time - record.play_time);
  if (remainingSec < 60) return '即将播完';
  const mins = Math.ceil(remainingSec / 60);
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `剩余 ${h} 小时 ${m} 分钟` : `剩余 ${h} 小时`;
  }
  return `剩余 ${mins} 分钟`;
}

function parseKey(key: string): { source: string; id: string } {
  const plusIndex = key.indexOf('+');
  if (plusIndex === -1) return { source: key, id: '' };
  return {
    source: key.slice(0, plusIndex),
    id: key.slice(plusIndex + 1),
  };
}

/**
 * 播放记录没有豆瓣 ID，使用「记录 key + 片名 + 年份」组成确定性的缓存键传入 Spotlight 接口。
 */
export function buildRecordSpotlightKey(
  record: PlayRecord & { key: string },
): string {
  return `rec:${record.key}:${record.title.trim()}:${(record.year || '').trim()}`;
}

export default function ContinueWatching({ className }: ContinueWatchingProps) {
  const [playRecords, setPlayRecords] = useState<
    (PlayRecord & { key: string })[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [backdrops, setBackdrops] = useState<
    Record<string, SpotlightBackdrop | null>
  >({});
  const [loadedBackdrops, setLoadedBackdrops] = useState<
    Record<string, boolean>
  >({});
  const fetchedSignatureRef = useRef('');

  const visiblePlayRecords = useMemo(
    () => playRecords.slice(0, 20),
    [playRecords],
  );

  const updatePlayRecords = useCallback(
    (allRecords: Record<string, PlayRecord>) => {
      const sortedRecords = Object.entries(allRecords)
        .filter(([key]) => isPlayableHistoryKey(key))
        .map(([key, record]) => ({
          ...record,
          key,
        }))
        .sort((left, right) => right.save_time - left.save_time);

      setPlayRecords(sortedRecords);
    },
    [],
  );

  useEffect(() => {
    const fetchPlayRecords = async () => {
      try {
        setLoading(true);
        const allRecords = await getAllPlayRecords();
        updatePlayRecords(allRecords);
      } catch {
        setPlayRecords([]);
      } finally {
        setLoading(false);
      }
    };

    void fetchPlayRecords();

    const unsubscribe = subscribeToDataUpdates<Record<string, PlayRecord>>(
      'playRecordsUpdated',
      (newRecords) => {
        updatePlayRecords(newRecords);
      },
    );

    return unsubscribe;
  }, [updatePlayRecords]);

  // 异步通过 Spotlight 接口拉取横版剧照（不阻塞首屏，最多 20 条）
  useEffect(() => {
    if (visiblePlayRecords.length === 0) return;

    const payload = visiblePlayRecords.map((record) => ({
      doubanId: buildRecordSpotlightKey(record),
      title: record.title,
      year: record.year,
      type: record.total_episodes > 1 ? ('tv' as const) : ('movie' as const),
    }));
    const signature = JSON.stringify(payload);
    if (fetchedSignatureRef.current === signature) return;
    fetchedSignatureRef.current = signature;

    const controller = new AbortController();
    fetch('/api/tmdb?action=spotlight', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: signature,
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: Record<string, SpotlightBackdrop | null> | null) => {
        if (data && typeof data === 'object') {
          setBackdrops((prev) => ({ ...prev, ...data }));
        }
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, [visiblePlayRecords]);

  if (!loading && playRecords.length === 0) {
    return null;
  }

  return (
    <section className={`mb-10 ${className || ''}`}>
      <div className='mb-4 flex items-center justify-between gap-3'>
        <h2 className='text-lg sm:text-xl font-semibold tracking-tight text-[var(--ink-primary)]'>
          继续观看
        </h2>
        <div className='flex items-center gap-4'>
          {!loading && playRecords.length > 0 && (
            <button
              type='button'
              className='text-xs sm:text-sm text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]'
              onClick={async () => {
                await clearAllPlayRecords();
                setPlayRecords([]);
              }}
            >
              清空
            </button>
          )}
          <Link
            href='/me?tab=history'
            className='inline-flex items-center text-xs sm:text-sm text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
          >
            全部历史
            <ChevronRight className='ml-0.5 h-4 w-4' aria-hidden='true' />
          </Link>
        </div>
      </div>

      <ScrollableRow>
        {loading
          ? Array.from({ length: 5 }).map((_, index) => (
              <div
                key={index}
                className='min-w-[240px] w-[240px] sm:min-w-[280px] sm:w-[280px]'
              >
                <div className='aspect-video w-full rounded-xl image-placeholder-shimmer' />
                <div className='mt-2 h-4 w-2/3 rounded bg-white/10' />
                <div className='mt-1 h-3 w-1/2 rounded bg-white/10' />
              </div>
            ))
          : visiblePlayRecords.map((record) => {
              const { source, id } = parseKey(record.key);
              const progress = getProgress(record);
              const remaining = formatRemaining(record);
              const cacheKey = buildRecordSpotlightKey(record);
              const backdropUrl = backdrops[cacheKey]?.backdrop || '';
              const isBackdropLoaded = Boolean(
                backdropUrl && loadedBackdrops[cacheKey],
              );
              const href =
                buildVideoTargetUrl({
                  origin: 'vod',
                  from: 'playrecord',
                  source,
                  id,
                  title: record.title,
                  year: record.year,
                  isAggregate: false,
                  query: record.search_title || '',
                  searchType: record.total_episodes > 1 ? 'tv' : 'movie',
                }) || '#';

              return (
                <div
                  key={record.key}
                  className='group relative min-w-[240px] w-[240px] sm:min-w-[280px] sm:w-[280px]'
                >
                  <Link href={href} className='block'>
                    <motion.div
                      whileTap={{ scale: INFUSE_TAP_SCALE }}
                      transition={INFUSE_SPRING}
                    >
                      <div className='relative aspect-video w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:scale-[1.03] group-hover:border-[var(--border-strong)] group-hover:shadow-[0_14px_34px_-10px_rgba(0,0,0,0.75)] motion-reduce:group-hover:scale-100'>
                        {/* 竖版海报裁切居中作为初始封面 */}
                        <ExternalImage
                          src={record.cover}
                          alt={record.title}
                          fill
                          sizes='(max-width: 640px) 240px, 280px'
                          referrerPolicy='no-referrer'
                          className='object-cover object-center'
                        />

                        {/* TMDB 横版剧照到达后淡入替换 */}
                        {backdropUrl && (
                          <ExternalImage
                            src={backdropUrl}
                            alt={record.title}
                            fill
                            sizes='(max-width: 640px) 240px, 280px'
                            onLoad={() =>
                              setLoadedBackdrops((prev) =>
                                prev[cacheKey]
                                  ? prev
                                  : { ...prev, [cacheKey]: true },
                              )
                            }
                            className={`object-cover object-center transition-opacity duration-500 ${
                              isBackdropLoaded ? 'opacity-100' : 'opacity-0'
                            }`}
                          />
                        )}

                        {/* 底部渐变遮罩 */}
                        <div
                          aria-hidden='true'
                          className='pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/20 to-transparent'
                        />

                        {/* 居中悬浮播放图标 */}
                        <div
                          aria-hidden='true'
                          className='pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 group-hover:opacity-100'
                        >
                          <span className='flex h-10 w-10 items-center justify-center rounded-full bg-[var(--action)] text-[var(--action-ink)] shadow-lg'>
                            <Play className='h-4 w-4 fill-current ml-0.5' />
                          </span>
                        </div>

                        {/* 底部文字与进度条 */}
                        <div className='absolute inset-x-0 bottom-0 p-3'>
                          <div className='flex items-center justify-between gap-2 text-[11px] tabular-nums text-white/80'>
                            <span>
                              {record.total_episodes > 1
                                ? `第 ${record.index} 集 / 共 ${record.total_episodes} 集`
                                : record.source_name || '电影'}
                            </span>
                            {remaining && <span>{remaining}</span>}
                          </div>
                          <div className='mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--accent-soft)]'>
                            <div
                              className='h-full rounded-full bg-[var(--accent)] transition-all duration-300'
                              style={{ width: `${progress}%` }}
                            />
                          </div>
                        </div>
                      </div>

                      <div className='mt-2 px-0.5'>
                        <p className='truncate text-sm font-medium text-[var(--ink-primary)]'>
                          {record.title}
                        </p>
                        <p className='mt-0.5 truncate text-xs text-[var(--ink-muted)]'>
                          {record.source_name}
                        </p>
                      </div>
                    </motion.div>
                  </Link>

                  {/* 删除单条记录按钮 */}
                  <button
                    type='button'
                    aria-label={`移除 ${record.title} 观看记录`}
                    onClick={async (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      await deletePlayRecord(source, id);
                      setPlayRecords((prev) =>
                        prev.filter((item) => item.key !== record.key),
                      );
                    }}
                    className='absolute top-2 right-2 z-10 inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-black/55 text-white/80 opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100 backdrop-blur-md transition-all hover:bg-black/80 hover:text-white'
                  >
                    <X className='h-3.5 w-3.5' aria-hidden='true' />
                  </button>
                </div>
              );
            })}
      </ScrollableRow>
    </section>
  );
}
