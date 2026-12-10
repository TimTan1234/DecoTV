'use client';

import { ChevronLeft, ChevronRight, Film } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { memo, useCallback, useEffect, useRef, useState } from 'react';

import ExternalImage from '@/components/ExternalImage';

// ============================================================================
// Types
// ============================================================================

export interface RecommendItem {
  id: string;
  title: string;
  poster?: string;
  rate?: string;
  year?: string;
  type?: string;
}

interface MovieRecommendsProps {
  /** 推荐影片列表 */
  recommends: RecommendItem[];
  /** 是否正在加载 */
  loading?: boolean;
  /** 最多显示数量 */
  maxDisplay?: number;
}

// ============================================================================
// Sub Components
// ============================================================================

/**
 * 推荐影片卡片
 */
const RecommendCard = memo(function RecommendCard({
  item,
  onClick,
}: {
  item: RecommendItem;
  onClick: () => void;
}) {
  return (
    <div
      onClick={onClick}
      className='group w-32 sm:w-36 shrink-0 cursor-pointer'
    >
      {/* 封面 */}
      <div className='relative aspect-2/3 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-all duration-300 group-hover:scale-[1.03] group-hover:border-[var(--border-strong)] group-hover:shadow-[0_12px_28px_rgba(0,0,0,0.45)]'>
        {item.poster ? (
          <ExternalImage
            src={item.poster}
            alt={item.title}
            fill
            className='object-cover'
            referrerPolicy='no-referrer'
            sizes='144px'
          />
        ) : (
          <div className='flex h-full w-full items-center justify-center'>
            <Film className='h-7 w-7 text-[var(--ink-muted)]' />
          </div>
        )}

        {/* 评分角标 */}
        {item.rate && parseFloat(item.rate) > 0 && (
          <div className='absolute top-2 right-2 rounded-full border border-white/15 bg-black/55 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-[var(--ink-primary)] backdrop-blur-md'>
            {item.rate}
          </div>
        )}

        {/* 悬浮遮罩 */}
        <div className='absolute inset-0 bg-black/0 transition-colors group-hover:bg-black/20' />
      </div>

      {/* 标题 */}
      <div className='mt-2 px-0.5'>
        <h4 className='truncate text-sm font-medium text-[var(--ink-primary)]'>
          {item.title}
        </h4>
        {item.year && (
          <p className='mt-0.5 tabular-nums text-xs text-[var(--ink-muted)]'>
            {item.year}
          </p>
        )}
      </div>
    </div>
  );
});

const RecommendSkeleton = memo(function RecommendSkeleton() {
  return (
    <div className='w-32 sm:w-36 shrink-0 animate-pulse'>
      <div className='aspect-2/3 rounded-xl bg-white/10' />
      <div className='mt-2 space-y-1 px-0.5'>
        <div className='h-4 w-3/4 rounded bg-white/10' />
        <div className='h-3 w-1/2 rounded bg-white/10' />
      </div>
    </div>
  );
});

// ============================================================================
// Main Component
// ============================================================================

export const MovieRecommends = memo(function MovieRecommends({
  recommends,
  loading = false,
  maxDisplay = 10,
}: MovieRecommendsProps) {
  const router = useRouter();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const displayItems = recommends.slice(0, maxDisplay);

  // 检查滚动状态
  const checkScrollState = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    setCanScrollLeft(container.scrollLeft > 0);
    setCanScrollRight(
      container.scrollWidth > container.clientWidth &&
        container.scrollLeft <
          container.scrollWidth - container.clientWidth - 10,
    );
  }, []);

  useEffect(() => {
    checkScrollState();
  }, [checkScrollState, displayItems.length, loading]);

  // 滚动处理
  const handleScroll = useCallback(
    (direction: 'left' | 'right') => {
      const container = scrollContainerRef.current;
      if (!container) return;

      const scrollAmount = direction === 'left' ? -300 : 300;
      container.scrollBy({ left: scrollAmount, behavior: 'smooth' });

      // 延迟检查滚动状态
      setTimeout(checkScrollState, 300);
    },
    [checkScrollState],
  );

  // 点击推荐影片
  const handleClick = useCallback(
    (item: RecommendItem) => {
      // 跳转到搜索页
      const searchParams = new URLSearchParams();
      searchParams.set('q', item.title);
      if (item.year) {
        searchParams.set('year', item.year);
      }
      router.push(`/search?${searchParams.toString()}`);
    },
    [router],
  );

  // 如果没有推荐且不在加载中，不显示
  if (!loading && recommends.length === 0) {
    return null;
  }

  return (
    <section className='relative rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 backdrop-blur-md'>
      {/* 标题 */}
      <div className='mb-4 flex items-center justify-between'>
        <h3 className='flex items-center gap-2 text-base sm:text-lg font-semibold text-[var(--ink-primary)]'>
          <Film className='h-4 w-4 text-[var(--ink-secondary)]' />
          相关推荐
        </h3>

        {/* 滚动按钮 */}
        {displayItems.length > 4 && (
          <div className='flex gap-1.5'>
            <button
              type='button'
              onClick={() => handleScroll('left')}
              disabled={!canScrollLeft}
              aria-label='向左滚动推荐'
              className='inline-flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-white/[0.04] text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-30'
            >
              <ChevronLeft className='h-4 w-4' />
            </button>
            <button
              type='button'
              onClick={() => handleScroll('right')}
              disabled={!canScrollRight}
              aria-label='向右滚动推荐'
              className='inline-flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-white/[0.04] text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-30'
            >
              <ChevronRight className='h-4 w-4' />
            </button>
          </div>
        )}
      </div>

      {/* 滚动容器 */}
      <div
        ref={scrollContainerRef}
        onScroll={checkScrollState}
        className='no-scrollbar flex gap-4 overflow-x-auto pb-2'
      >
        {loading
          ? Array.from({ length: 6 }).map((_, i) => (
              <RecommendSkeleton key={i} />
            ))
          : displayItems.map((item) => (
              <RecommendCard
                key={item.id}
                item={item}
                onClick={() => handleClick(item)}
              />
            ))}
      </div>
    </section>
  );
});

export default MovieRecommends;
