'use client';

import { ChevronLeft, ChevronRight, LoaderCircle, User } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';

import type { DoubanCelebrity, DoubanMovieDetail } from '@/hooks/useDoubanInfo';

import ExternalImage from '@/components/ExternalImage';

interface MovieMetaInfoProps {
  detail: DoubanMovieDetail | null;
  loading?: boolean;
  showCast?: boolean;
  showSummary?: boolean;
  showTags?: boolean;
  primarySummaryLabel?: string;
  secondarySummary?: string;
  secondarySummaryLabel?: string;
  secondarySummaryLoading?: boolean;
}

const MetaTags = memo(function MetaTags({
  genres,
  countries,
  year,
  durations,
}: {
  genres?: string[];
  countries?: string[];
  year?: string;
  durations?: string[];
}) {
  const allTags = [
    ...(year ? [year] : []),
    ...(genres || []),
    ...(countries || []),
    ...(durations || []),
  ];

  if (allTags.length === 0) return null;

  return (
    <div className='flex flex-wrap gap-2'>
      {allTags.map((tag, index) => (
        <span
          key={`${tag}-${index}`}
          className='inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-2.5 py-1 text-xs font-medium text-[var(--ink-secondary)]'
        >
          {tag}
        </span>
      ))}
    </div>
  );
});

const CelebrityCard = memo(function CelebrityCard({
  celebrity,
  role,
}: {
  celebrity: DoubanCelebrity;
  role?: string;
}) {
  const [imageError, setImageError] = useState(false);
  const avatarUrl = celebrity.avatars?.medium || celebrity.avatars?.small;

  return (
    <div className='flex w-20 shrink-0 flex-col items-center'>
      <div className='relative h-16 w-16 overflow-hidden rounded-full border border-[var(--border-subtle)] bg-white/[0.06]'>
        {avatarUrl && !imageError ? (
          <ExternalImage
            src={avatarUrl}
            alt={celebrity.name}
            fill
            className='object-cover'
            referrerPolicy='no-referrer'
            onError={() => setImageError(true)}
            sizes='64px'
          />
        ) : (
          <div className='flex h-full w-full items-center justify-center'>
            <User className='h-7 w-7 text-[var(--ink-muted)]' />
          </div>
        )}
      </div>

      <p className='mt-2 w-full truncate text-center text-xs font-medium text-[var(--ink-primary)]'>
        {celebrity.name}
      </p>

      {role ? (
        <p className='w-full truncate text-center text-xs text-[var(--ink-muted)]'>
          {role}
        </p>
      ) : null}
    </div>
  );
});

const CastSlider = memo(function CastSlider({
  directors,
  casts,
}: {
  directors?: DoubanCelebrity[];
  casts?: DoubanCelebrity[];
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showLeftArrow, setShowLeftArrow] = useState(false);
  const [showRightArrow, setShowRightArrow] = useState(false);

  const allCelebrities = [
    ...(directors?.map((director) => ({ ...director, role: '导演' })) || []),
    ...(casts?.map((cast) => ({
      ...cast,
      role: cast.roles?.join('/') || '演员',
    })) || []),
  ];

  const handleScroll = useCallback(() => {
    if (!scrollRef.current) return;
    const { scrollLeft, scrollWidth, clientWidth } = scrollRef.current;
    setShowLeftArrow(scrollLeft > 10);
    setShowRightArrow(
      scrollWidth > clientWidth && scrollLeft + clientWidth < scrollWidth - 10,
    );
  }, []);

  useEffect(() => {
    handleScroll();
  }, [handleScroll, allCelebrities.length]);

  const scroll = useCallback((direction: 'left' | 'right') => {
    if (!scrollRef.current) return;
    scrollRef.current.scrollBy({
      left: direction === 'left' ? -200 : 200,
      behavior: 'smooth',
    });
  }, []);

  if (allCelebrities.length === 0) return null;

  return (
    <div className='relative'>
      <h3 className='mb-3 text-sm sm:text-base font-semibold text-[var(--ink-primary)]'>
        演职员
      </h3>

      <div className='relative'>
        {showLeftArrow ? (
          <button
            type='button'
            onClick={() => scroll('left')}
            className='absolute left-0 top-1/2 z-10 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--ink-primary)] shadow-lg backdrop-blur-md transition-colors hover:border-[var(--border-strong)]'
            aria-label='向左滚动演职员'
          >
            <ChevronLeft className='h-4 w-4' />
          </button>
        ) : null}

        {showRightArrow ? (
          <button
            type='button'
            onClick={() => scroll('right')}
            className='absolute right-0 top-1/2 z-10 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--ink-primary)] shadow-lg backdrop-blur-md transition-colors hover:border-[var(--border-strong)]'
            aria-label='向右滚动演职员'
          >
            <ChevronRight className='h-4 w-4' />
          </button>
        ) : null}

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className='no-scrollbar flex gap-4 overflow-x-auto pb-2'
        >
          {allCelebrities.map((celebrity, index) => (
            <CelebrityCard
              key={`${celebrity.id}-${index}`}
              celebrity={celebrity}
              role={celebrity.role}
            />
          ))}
        </div>
      </div>
    </div>
  );
});

const Summary = memo(function Summary({
  summary,
  primarySummaryLabel = '豆瓣简介',
  secondarySummary,
  secondarySummaryLabel = 'TMDB 简介',
  secondarySummaryLoading = false,
}: {
  summary?: string;
  primarySummaryLabel?: string;
  secondarySummary?: string;
  secondarySummaryLabel?: string;
  secondarySummaryLoading?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const normalizedPrimary = (summary || '').trim();
  const normalizedSecondary = (secondarySummary || '').trim();
  const hasPrimary = Boolean(normalizedPrimary);
  const hasSecondary = Boolean(normalizedSecondary);

  const tabs = [
    hasPrimary
      ? {
          key: 'primary' as const,
          label: primarySummaryLabel,
          value: normalizedPrimary,
        }
      : null,
    hasSecondary || secondarySummaryLoading
      ? {
          key: 'secondary' as const,
          label: secondarySummaryLabel,
          value: normalizedSecondary,
        }
      : null,
  ].filter(Boolean) as Array<{
    key: 'primary' | 'secondary';
    label: string;
    value: string;
  }>;

  const [activeTab, setActiveTab] = useState<'primary' | 'secondary'>(
    hasPrimary ? 'primary' : 'secondary',
  );

  if (tabs.length === 0) {
    return null;
  }

  const currentTab = tabs.find((tab) => tab.key === activeTab) || tabs[0];
  const isSecondaryActive = currentTab.key === 'secondary';
  const isLoading =
    isSecondaryActive && secondarySummaryLoading && !currentTab.value;
  const currentSummary = currentTab.value;

  if (!currentSummary && !isLoading) {
    return null;
  }

  const isLong = currentSummary.length > 200;
  const displayText = expanded ? currentSummary : currentSummary.slice(0, 200);

  return (
    <div className='space-y-2'>
      <div className='flex items-center justify-between gap-3'>
        <h3 className='text-sm sm:text-base font-semibold text-[var(--ink-primary)]'>
          剧情简介
        </h3>
        {tabs.length > 1 ? (
          <div className='inline-flex rounded-full border border-[var(--border-subtle)] bg-white/[0.04] p-0.5'>
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type='button'
                onClick={() => {
                  setActiveTab(tab.key);
                  setExpanded(false);
                }}
                className={`rounded-full px-3 py-1 text-xs transition-colors ${
                  currentTab.key === tab.key
                    ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {isLoading ? (
        <div className='flex items-center gap-2 text-sm text-[var(--ink-secondary)]'>
          <LoaderCircle className='h-4 w-4 animate-spin text-[var(--accent)]' />
          <span>TMDB 简介加载中…</span>
        </div>
      ) : (
        <>
          <p className='text-sm leading-relaxed text-[var(--ink-secondary)]'>
            {displayText}
            {!expanded && isLong ? '...' : ''}
          </p>
          {isLong ? (
            <button
              type='button'
              onClick={() => setExpanded((prev) => !prev)}
              className='text-xs font-medium text-[var(--ink-primary)] hover:underline'
            >
              {expanded ? '收起' : '展开更多'}
            </button>
          ) : null}
        </>
      )}
    </div>
  );
});

const Skeleton = memo(function Skeleton() {
  return (
    <div className='animate-pulse space-y-5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5'>
      <div className='flex gap-2'>
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className='h-6 w-16 rounded-full bg-white/10' />
        ))}
      </div>

      <div>
        <div className='mb-3 h-5 w-20 rounded bg-white/10' />
        <div className='flex gap-4'>
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className='flex w-20 flex-col items-center'>
              <div className='h-16 w-16 rounded-full bg-white/10' />
              <div className='mt-2 h-3 w-12 rounded bg-white/10' />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});

function MovieMetaInfoComponent({
  detail,
  loading = false,
  showCast = true,
  showSummary = true,
  showTags = true,
  primarySummaryLabel = '豆瓣简介',
  secondarySummary,
  secondarySummaryLabel = 'TMDB 简介',
  secondarySummaryLoading = false,
}: MovieMetaInfoProps) {
  if (loading) {
    return <Skeleton />;
  }

  if (!detail) {
    return null;
  }

  return (
    <section className='space-y-5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 backdrop-blur-md'>
      {showTags ? (
        <MetaTags
          genres={detail.genres}
          countries={detail.countries}
          year={detail.year}
          durations={detail.durations}
        />
      ) : null}

      {showCast ? (
        <CastSlider directors={detail.directors} casts={detail.casts} />
      ) : null}

      {showSummary ? (
        <Summary
          summary={detail.summary}
          primarySummaryLabel={primarySummaryLabel}
          secondarySummary={secondarySummary}
          secondarySummaryLabel={secondarySummaryLabel}
          secondarySummaryLoading={secondarySummaryLoading}
        />
      ) : null}
    </section>
  );
}

export const MovieMetaInfo = memo(MovieMetaInfoComponent);

export default MovieMetaInfo;
