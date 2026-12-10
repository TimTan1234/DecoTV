'use client';

import { ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { Suspense, useEffect, useMemo, useState } from 'react';

import { useModalVariant } from '@/hooks/useModalVariant';

import ContinueWatching from '@/components/ContinueWatching';
import DecoTVFooterCard from '@/components/DecoTVFooterCard';
import HomeSpotlightHero from '@/components/HomeSpotlightHero';
import PageLayout from '@/components/PageLayout';
import ScrollableRow from '@/components/ScrollableRow';
import { useSite } from '@/components/SiteProvider';
import { Modal } from '@/components/ui/Modal';
import VideoCard from '@/components/VideoCard';

import { useGlobalCache } from '@/contexts/GlobalCacheContext';

function HomeClient() {
  const { announcement } = useSite();
  const [showAnnouncement, setShowAnnouncement] = useState(false);
  const modalVariant = useModalVariant();

  const { homeData, homeLoading, fetchHomeData } = useGlobalCache();

  const hotMovies = useMemo(
    () => homeData?.hotMovies ?? [],
    [homeData?.hotMovies],
  );
  const hotTvShows = useMemo(
    () => homeData?.hotTvShows ?? [],
    [homeData?.hotTvShows],
  );
  const hotVarietyShows = useMemo(
    () => homeData?.hotVarietyShows ?? [],
    [homeData?.hotVarietyShows],
  );
  const bangumiCalendarData = useMemo(
    () => homeData?.bangumiCalendar ?? [],
    [homeData?.bangumiCalendar],
  );

  const HOME_SECTION_LIMIT = 24;
  const topMovies = useMemo(() => hotMovies.slice(0, 10), [hotMovies]);
  const topTvShows = useMemo(() => hotTvShows.slice(0, 10), [hotTvShows]);
  const hotVarietyShowsPreview = useMemo(
    () => hotVarietyShows.slice(0, HOME_SECTION_LIMIT),
    [hotVarietyShows],
  );

  const loading = homeLoading && !homeData;

  useEffect(() => {
    void fetchHomeData();
  }, [fetchHomeData]);

  useEffect(() => {
    if (typeof window !== 'undefined' && announcement) {
      const hasSeenAnnouncement = localStorage.getItem('hasSeenAnnouncement');
      if (hasSeenAnnouncement !== announcement) {
        setShowAnnouncement(true);
      }
    }
  }, [announcement]);

  const handleCloseAnnouncement = (text: string) => {
    setShowAnnouncement(false);
    localStorage.setItem('hasSeenAnnouncement', text);
  };

  const todayAnimes = useMemo(() => {
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const currentWeekday = weekdays[new Date().getDay()];
    const items =
      bangumiCalendarData.find((item) => item.weekday.en === currentWeekday)
        ?.items || [];
    return items
      .filter((anime) => anime && anime.id)
      .slice(0, HOME_SECTION_LIMIT);
  }, [bangumiCalendarData]);

  return (
    <PageLayout>
      <div className='mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8 pt-4 sm:pt-6 pb-8'>
        {/* Spotlight Hero */}
        <HomeSpotlightHero
          hotMovies={hotMovies}
          hotTvShows={hotTvShows}
          loading={loading}
        />

        {/* 继续观看（横版 16:9 卡片） */}
        <ContinueWatching />

        {/* 电影 Top 10 */}
        <section className='mb-10'>
          <div className='mb-4 flex items-center justify-between'>
            <h2 className='text-lg sm:text-xl font-semibold tracking-tight text-[var(--ink-primary)]'>
              电影 Top 10
            </h2>
            <Link
              href='/douban?type=movie'
              className='inline-flex min-h-[32px] items-center py-1.5 text-xs sm:text-sm text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
            >
              查看更多
              <ChevronRight className='ml-0.5 h-4 w-4' aria-hidden='true' />
            </Link>
          </div>
          <ScrollableRow>
            {loading
              ? Array.from({ length: 8 }).map((_, index) => (
                  <div
                    key={index}
                    className='min-w-28 w-28 sm:min-w-44 sm:w-44'
                  >
                    <div className='aspect-2/3 w-full rounded-xl image-placeholder-shimmer' />
                    <div className='mt-2 h-4 w-3/4 rounded bg-white/10' />
                  </div>
                ))
              : topMovies.map((movie, index) => (
                  <div
                    key={movie.id}
                    className='relative min-w-28 w-28 sm:min-w-44 sm:w-44'
                  >
                    <span
                      aria-hidden='true'
                      className='pointer-events-none absolute -top-2 -left-2 z-20 flex h-8 min-w-8 items-center justify-center rounded-xl border border-white/15 bg-black/75 px-2 text-base sm:text-lg font-bold tabular-nums text-[var(--ink-primary)] shadow-lg backdrop-blur-md'
                    >
                      {index + 1}
                    </span>
                    <VideoCard
                      from='douban'
                      title={movie.title}
                      poster={movie.poster}
                      douban_id={Number(movie.id)}
                      rate={movie.rate}
                      year={movie.year}
                      type='movie'
                    />
                  </div>
                ))}
          </ScrollableRow>
        </section>

        {/* 剧集 Top 10 */}
        <section className='mb-10'>
          <div className='mb-4 flex items-center justify-between'>
            <h2 className='text-lg sm:text-xl font-semibold tracking-tight text-[var(--ink-primary)]'>
              剧集 Top 10
            </h2>
            <Link
              href='/douban?type=tv'
              className='inline-flex min-h-[32px] items-center py-1.5 text-xs sm:text-sm text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
            >
              查看更多
              <ChevronRight className='ml-0.5 h-4 w-4' aria-hidden='true' />
            </Link>
          </div>
          <ScrollableRow>
            {loading
              ? Array.from({ length: 8 }).map((_, index) => (
                  <div
                    key={index}
                    className='min-w-28 w-28 sm:min-w-44 sm:w-44'
                  >
                    <div className='aspect-2/3 w-full rounded-xl image-placeholder-shimmer' />
                    <div className='mt-2 h-4 w-3/4 rounded bg-white/10' />
                  </div>
                ))
              : topTvShows.map((show, index) => (
                  <div
                    key={show.id}
                    className='relative min-w-28 w-28 sm:min-w-44 sm:w-44'
                  >
                    <span
                      aria-hidden='true'
                      className='pointer-events-none absolute -top-2 -left-2 z-20 flex h-8 min-w-8 items-center justify-center rounded-xl border border-white/15 bg-black/75 px-2 text-base sm:text-lg font-bold tabular-nums text-[var(--ink-primary)] shadow-lg backdrop-blur-md'
                    >
                      {index + 1}
                    </span>
                    <VideoCard
                      from='douban'
                      title={show.title}
                      poster={show.poster}
                      douban_id={Number(show.id)}
                      rate={show.rate}
                      year={show.year}
                      type='tv'
                    />
                  </div>
                ))}
          </ScrollableRow>
        </section>

        {/* 新番放送 */}
        <section className='mb-10'>
          <div className='mb-4 flex items-center justify-between'>
            <h2 className='text-lg sm:text-xl font-semibold tracking-tight text-[var(--ink-primary)]'>
              新番放送
            </h2>
            <Link
              href='/douban?type=anime'
              className='inline-flex min-h-[32px] items-center py-1.5 text-xs sm:text-sm text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
            >
              查看更多
              <ChevronRight className='ml-0.5 h-4 w-4' aria-hidden='true' />
            </Link>
          </div>
          <ScrollableRow>
            {loading
              ? Array.from({ length: 8 }).map((_, index) => (
                  <div
                    key={index}
                    className='min-w-28 w-28 sm:min-w-44 sm:w-44'
                  >
                    <div className='aspect-2/3 w-full rounded-xl image-placeholder-shimmer' />
                    <div className='mt-2 h-4 w-3/4 rounded bg-white/10' />
                  </div>
                ))
              : todayAnimes.map((anime, index) => (
                  <div
                    key={`${anime.id}-${index}`}
                    className='min-w-28 w-28 sm:min-w-44 sm:w-44'
                  >
                    <VideoCard
                      from='douban'
                      title={anime.name_cn || anime.name}
                      poster={
                        anime.images?.large ||
                        anime.images?.common ||
                        anime.images?.medium ||
                        anime.images?.small ||
                        anime.images?.grid ||
                        '/logo.png'
                      }
                      douban_id={anime.id}
                      rate={anime.rating?.score?.toFixed(1) || ''}
                      year={anime.air_date?.split('-')?.[0] || ''}
                      isBangumi={true}
                    />
                  </div>
                ))}
          </ScrollableRow>
        </section>

        {/* 热门综艺 */}
        <section className='mb-10'>
          <div className='mb-4 flex items-center justify-between'>
            <h2 className='text-lg sm:text-xl font-semibold tracking-tight text-[var(--ink-primary)]'>
              热门综艺
            </h2>
            <Link
              href='/douban?type=show'
              className='inline-flex min-h-[32px] items-center py-1.5 text-xs sm:text-sm text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
            >
              查看更多
              <ChevronRight className='ml-0.5 h-4 w-4' aria-hidden='true' />
            </Link>
          </div>
          <ScrollableRow>
            {loading
              ? Array.from({ length: 8 }).map((_, index) => (
                  <div
                    key={index}
                    className='min-w-28 w-28 sm:min-w-44 sm:w-44'
                  >
                    <div className='aspect-2/3 w-full rounded-xl image-placeholder-shimmer' />
                    <div className='mt-2 h-4 w-3/4 rounded bg-white/10' />
                  </div>
                ))
              : hotVarietyShowsPreview.map((show, index) => (
                  <div
                    key={`${show.id}-${index}`}
                    className='min-w-28 w-28 sm:min-w-44 sm:w-44'
                  >
                    <VideoCard
                      from='douban'
                      title={show.title}
                      poster={show.poster}
                      douban_id={Number(show.id)}
                      rate={show.rate}
                      year={show.year}
                    />
                  </div>
                ))}
          </ScrollableRow>
        </section>

        {/* 低调单行页脚 */}
        <DecoTVFooterCard
          onOpenAnnouncement={
            announcement ? () => setShowAnnouncement(true) : undefined
          }
        />
      </div>

      {announcement && (
        <Modal
          open={showAnnouncement}
          onClose={() => handleCloseAnnouncement(announcement)}
          variant={modalVariant}
          title='公告'
          className='md:w-[min(28rem,calc(100vw-2rem))]'
        >
          <div className='space-y-5'>
            <div className='rounded-xl border border-[var(--border-subtle)] bg-white/[0.04] p-4'>
              <p className='text-sm leading-relaxed text-[var(--ink-secondary)]'>
                {announcement}
              </p>
            </div>
            <button
              type='button'
              onClick={() => handleCloseAnnouncement(announcement)}
              className='btn-action w-full py-2.5 text-sm'
            >
              我知道了
            </button>
          </div>
        </Modal>
      )}
    </PageLayout>
  );
}

export default function Home() {
  return (
    <Suspense>
      <HomeClient />
    </Suspense>
  );
}
