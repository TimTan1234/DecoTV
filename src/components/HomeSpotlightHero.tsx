'use client';

import {
  Check,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  Plus,
  Star,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Favorite, PlayRecord } from '@/lib/db.client';
import {
  deleteFavorite,
  getAllFavorites,
  getAllPlayRecords,
  saveFavorite,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import {
  findMatchingFavoriteKeys,
  splitFavoriteKey,
} from '@/lib/favorite-match';
import {
  INFUSE_EASE,
  INFUSE_EXIT_TRANSITION,
  INFUSE_FADE_TRANSITION,
  INFUSE_SPRING,
} from '@/lib/motion';
import { pickSpotlightItems, type SpotlightItem } from '@/lib/spotlight-pick';
import type { DoubanItem } from '@/lib/types';

import ExternalImage from '@/components/ExternalImage';
import { buildVideoTargetUrl } from '@/components/video-card/helpers';

interface SpotlightMeta {
  backdrop: string;
  overview: string;
}

interface HomeSpotlightHeroProps {
  hotMovies: DoubanItem[];
  hotTvShows: DoubanItem[];
  loading: boolean;
}

const AUTOPLAY_INTERVAL_MS = 7000;

export default function HomeSpotlightHero({
  hotMovies,
  hotTvShows,
  loading,
}: HomeSpotlightHeroProps) {
  // 只在首次读到观看历史时用于排除，之后历史变化不重排，避免轮播中途换片
  const [watched, setWatched] = useState<PlayRecord[] | null>(null);
  useEffect(() => {
    let active = true;
    getAllPlayRecords()
      .then((records) => {
        if (active) setWatched(Object.values(records));
      })
      .catch(() => {
        if (active) setWatched([]);
      });
    return () => {
      active = false;
    };
  }, []);

  const slides = useMemo(
    () =>
      watched === null
        ? []
        : pickSpotlightItems(hotMovies, hotTvShows, watched),
    [hotMovies, hotTvShows, watched],
  );

  const [activeIndex, setActiveIndex] = useState(0);
  const [isHovered, setIsHovered] = useState(false);
  const [isPausedByUser, setIsPausedByUser] = useState(false);
  const [isPageHidden, setIsPageHidden] = useState(false);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);

  const [spotlightMap, setSpotlightMap] = useState<
    Record<string, SpotlightMeta | null>
  >({});
  const [loadedBackdrops, setLoadedBackdrops] = useState<
    Record<string, boolean>
  >({});
  const [favoritesMap, setFavoritesMap] = useState<Record<string, Favorite>>(
    {},
  );
  const fetchedSignatureRef = useRef('');

  // 监听 prefers-reduced-motion 与页面可见性
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const updateMotion = () => setPrefersReducedMotion(mediaQuery.matches);
    updateMotion();
    mediaQuery.addEventListener('change', updateMotion);

    const handleVisibility = () => {
      setIsPageHidden(document.hidden);
    };
    handleVisibility();
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      mediaQuery.removeEventListener('change', updateMotion);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  // 订阅收藏数据变化，保持次按钮收藏状态同步
  useEffect(() => {
    let active = true;
    getAllFavorites()
      .then((all) => {
        if (active) setFavoritesMap(all);
      })
      .catch(() => undefined);

    const unsubscribe = subscribeToDataUpdates<Record<string, Favorite>>(
      'favoritesUpdated',
      (nextFavorites) => {
        setFavoritesMap(nextFavorites);
      },
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // 异步请求 TMDB Spotlight（不阻塞首屏渲染）
  useEffect(() => {
    if (slides.length === 0) return;

    const payload = slides.map((item) => ({
      doubanId: String(item.id),
      title: item.title,
      year: item.year,
      type: item.mediaType,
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
      .then((data: Record<string, SpotlightMeta | null> | null) => {
        if (data && typeof data === 'object') {
          setSpotlightMap((prev) => ({ ...prev, ...data }));
        }
      })
      .catch(() => {
        // TMDB 未启用或网络异常时静默保留模糊海报
      });

    return () => controller.abort();
  }, [slides]);

  // 防止 slides 数量变化时索引越界
  useEffect(() => {
    if (activeIndex >= slides.length && slides.length > 0) {
      setActiveIndex(0);
    }
  }, [activeIndex, slides.length]);

  const shouldAutoPlay =
    slides.length > 1 &&
    !isHovered &&
    !isPausedByUser &&
    !isPageHidden &&
    !prefersReducedMotion;

  useEffect(() => {
    if (!shouldAutoPlay) return;
    const timer = window.setInterval(() => {
      setActiveIndex((prev) => (prev + 1) % slides.length);
    }, AUTOPLAY_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldAutoPlay, slides.length]);

  const handlePrev = useCallback(() => {
    if (slides.length <= 1) return;
    setActiveIndex((prev) => (prev - 1 + slides.length) % slides.length);
  }, [slides.length]);

  const handleNext = useCallback(() => {
    if (slides.length <= 1) return;
    setActiveIndex((prev) => (prev + 1) % slides.length);
  }, [slides.length]);

  const handleToggleFavorite = useCallback(
    async (item: SpotlightItem) => {
      const source = 'douban';
      const id = String(item.id);
      // 按作品匹配：播放页用播放源收藏的同名作品也算已收藏，取消时一起删掉
      const matchedKeys = findMatchingFavoriteKeys(favoritesMap, {
        source,
        id,
        title: item.title,
        year: item.year,
      });

      try {
        if (matchedKeys.length > 0) {
          await Promise.all(
            matchedKeys.map((key) => deleteFavorite(...splitFavoriteKey(key))),
          );
        } else {
          await saveFavorite(source, id, {
            title: item.title,
            source_name: item.mediaType === 'movie' ? '豆瓣电影' : '豆瓣剧集',
            year: item.year || '',
            cover: item.poster,
            total_episodes: item.mediaType === 'tv' ? 2 : 1,
            save_time: Date.now(),
            search_title: item.title,
          });
        }
      } catch {
        // 静默忽略收藏切换异常
      }
    },
    [favoritesMap],
  );

  // 首屏骨架（固定高度，防止 CLS）
  if ((loading || watched === null) && slides.length === 0) {
    return (
      <section
        aria-label='精选推荐'
        className='relative mb-8 h-[400px] sm:h-[460px] lg:h-[520px] w-full overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]'
      >
        <div className='absolute inset-0 image-placeholder-shimmer opacity-60' />
        <div className='relative z-10 flex h-full flex-col justify-end p-6 sm:p-10 lg:p-12'>
          <div className='h-5 w-16 rounded-full bg-white/10' />
          <div className='mt-3 h-9 w-64 max-w-full rounded-xl bg-white/10' />
          <div className='mt-3 h-4 w-40 rounded-lg bg-white/10' />
          <div className='mt-5 flex gap-3'>
            <div className='h-10 w-28 rounded-full bg-white/15' />
            <div className='h-10 w-10 rounded-full bg-white/10' />
          </div>
        </div>
      </section>
    );
  }

  if (slides.length === 0) {
    return null;
  }

  const currentSlide = slides[activeIndex] ?? slides[0];
  const currentId = String(currentSlide.id);
  const currentMeta = spotlightMap[currentId];
  const isCurrentFavorited =
    findMatchingFavoriteKeys(favoritesMap, {
      source: 'douban',
      id: currentId,
      title: currentSlide.title,
      year: currentSlide.year,
    }).length > 0;
  const playHref =
    buildVideoTargetUrl({
      origin: 'vod',
      from: 'douban',
      title: currentSlide.title,
      year: currentSlide.year,
      isAggregate: false,
      query: '',
      searchType: currentSlide.mediaType,
    }) || `/play?title=${encodeURIComponent(currentSlide.title.trim())}`;

  const isAutoPlayingUI = !isPausedByUser && !prefersReducedMotion;

  return (
    <section
      aria-label='精选推荐'
      aria-roledescription='carousel'
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className='relative mb-8 h-[400px] sm:h-[460px] lg:h-[520px] w-full overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[#0f1116] shadow-[0_24px_64px_rgba(0,0,0,0.5)]'
    >
      {/* 背景层：固定高度容器内渲染全部幻灯片背景，避免切换/剧照到达时 CLS */}
      {slides.map((slide, index) => {
        const slideId = String(slide.id);
        const isActive = index === activeIndex;
        const meta = spotlightMap[slideId];
        const backdropUrl = meta?.backdrop || '';
        const isBackdropLoaded = Boolean(
          backdropUrl && loadedBackdrops[slideId],
        );

        return (
          <motion.div
            key={`${slide.mediaType}-${slideId}`}
            aria-hidden={!isActive}
            initial={false}
            animate={{ opacity: isActive ? 1 : 0 }}
            transition={{
              duration: prefersReducedMotion ? 0.15 : 0.65,
              ease: INFUSE_EASE,
            }}
            className={`absolute inset-0 ${
              isActive ? 'pointer-events-auto' : 'pointer-events-none'
            }`}
          >
            {/* 模糊放大的竖版海报兜底背景 */}
            <ExternalImage
              src={slide.poster}
              alt=''
              fill
              sizes='100vw'
              loading={index === 0 ? 'eager' : 'lazy'}
              fetchPriority={index === 0 ? 'high' : 'auto'}
              referrerPolicy='no-referrer'
              className='object-cover object-center scale-110 blur-2xl brightness-[0.55]'
            />

            {/* TMDB 横版剧照到达后淡入替换 */}
            {backdropUrl && (
              <ExternalImage
                src={backdropUrl}
                alt={slide.title}
                fill
                sizes='100vw'
                loading={index === 0 ? 'eager' : 'lazy'}
                fetchPriority={index === 0 ? 'high' : 'auto'}
                onLoad={() =>
                  setLoadedBackdrops((prev) =>
                    prev[slideId] ? prev : { ...prev, [slideId]: true },
                  )
                }
                className={`object-cover object-center transition-opacity duration-700 ${
                  isBackdropLoaded ? 'opacity-100' : 'opacity-0'
                }`}
              />
            )}
          </motion.div>
        );
      })}

      {/* 暗部可读性渐层遮罩 */}
      <div
        aria-hidden='true'
        className='pointer-events-none absolute inset-0 bg-gradient-to-t from-[#0b0c0f] via-[#0b0c0f]/55 to-black/15'
      />
      <div
        aria-hidden='true'
        className='pointer-events-none absolute inset-0 bg-gradient-to-r from-[#0b0c0f]/90 via-[#0b0c0f]/45 to-transparent'
      />

      {/* 前景内容区 */}
      <div className='relative z-10 flex h-full flex-col justify-end p-6 sm:p-10 lg:p-12'>
        <AnimatePresence mode='wait' initial={false}>
          <motion.div
            key={`${currentSlide.mediaType}-${currentId}`}
            initial={{ opacity: 0, y: prefersReducedMotion ? 0 : 10 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: prefersReducedMotion
                ? INFUSE_FADE_TRANSITION
                : INFUSE_SPRING,
            }}
            exit={{
              opacity: 0,
              y: prefersReducedMotion ? 0 : -6,
              transition: INFUSE_EXIT_TRANSITION,
            }}
            className='max-w-xl space-y-3 sm:space-y-4'
          >
            {/* 元信息行 */}
            <div className='flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--ink-secondary)]'>
              <span className='rounded-full border border-white/15 bg-black/35 px-2.5 py-0.5 text-[var(--ink-primary)] backdrop-blur-md'>
                {currentSlide.mediaType === 'movie' ? '精选电影' : '精选剧集'}
              </span>
              {currentSlide.rate && (
                <span className='inline-flex items-center gap-1 rounded-full border border-white/10 bg-black/35 px-2.5 py-0.5 tabular-nums text-[var(--ink-primary)] backdrop-blur-md'>
                  <Star
                    className='h-3 w-3 fill-amber-400 text-amber-400'
                    aria-hidden='true'
                  />
                  {currentSlide.rate}
                </span>
              )}
              {currentSlide.year && (
                <span className='tabular-nums text-[var(--ink-secondary)]'>
                  {currentSlide.year}
                </span>
              )}
            </div>

            {/* 片名（点击进入详情页） */}
            <h1 className='text-2xl sm:text-4xl lg:text-5xl font-semibold tracking-tight text-[var(--ink-primary)] line-clamp-2'>
              <Link
                href={`/detail/${encodeURIComponent(currentId)}?${new URLSearchParams({ title: currentSlide.title, year: currentSlide.year || '', stype: currentSlide.mediaType }).toString()}`}
                className='transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--accent)] rounded-sm'
              >
                {currentSlide.title}
              </Link>
            </h1>

            {/* 简介（有 TMDB 数据时展示 2-3 行） */}
            {currentMeta?.overview && (
              <p className='text-sm sm:text-[15px] leading-relaxed text-[var(--ink-secondary)] line-clamp-2 sm:line-clamp-3'>
                {currentMeta.overview}
              </p>
            )}

            {/* 主次操作按钮 */}
            <div className='flex items-center gap-3 pt-1'>
              <Link
                href={playHref}
                className='btn-action inline-flex h-10 sm:h-11 items-center gap-2 px-6 text-sm sm:text-[15px]'
              >
                <Play className='h-4 w-4 fill-current' aria-hidden='true' />
                <span>播放</span>
              </Link>

              <button
                type='button'
                onClick={() => void handleToggleFavorite(currentSlide)}
                aria-label={isCurrentFavorited ? '取消收藏' : '加入收藏'}
                aria-pressed={isCurrentFavorited}
                className={`inline-flex h-10 w-10 sm:h-11 sm:w-11 items-center justify-center rounded-full border backdrop-blur-md transition-colors ${
                  isCurrentFavorited
                    ? 'border-transparent bg-[var(--action)] text-[var(--action-ink)]'
                    : 'border-white/20 bg-black/35 text-[var(--ink-primary)] hover:border-white/35 hover:bg-black/50'
                }`}
              >
                {isCurrentFavorited ? (
                  <Check className='h-4 w-4' aria-hidden='true' />
                ) : (
                  <Plus className='h-4 w-4' aria-hidden='true' />
                )}
              </button>
            </div>
          </motion.div>
        </AnimatePresence>

        {/* 底部控制栏：指示点 + 左右切换 + 暂停/播放按钮 */}
        {slides.length > 1 && (
          <div className='mt-6 flex items-center justify-between gap-4'>
            <div
              className='flex items-center gap-1'
              role='tablist'
              aria-label='精选推荐切换'
            >
              {slides.map((slide, index) => {
                const active = index === activeIndex;
                return (
                  <button
                    key={slide.id}
                    type='button'
                    role='tab'
                    aria-selected={active}
                    aria-label={`切换到第 ${index + 1} 张：${slide.title}`}
                    tabIndex={active ? 0 : -1}
                    onClick={() => setActiveIndex(index)}
                    onKeyDown={(e) => {
                      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') {
                        return;
                      }
                      e.preventDefault();
                      const nextIndex =
                        e.key === 'ArrowRight'
                          ? (index + 1) % slides.length
                          : (index - 1 + slides.length) % slides.length;
                      setActiveIndex(nextIndex);
                      const tabs =
                        e.currentTarget.parentElement?.querySelectorAll(
                          '[role="tab"]',
                        );
                      const nextTab = tabs?.[nextIndex];
                      if (nextTab instanceof HTMLElement) {
                        nextTab.focus();
                      }
                    }}
                    className='group/dot inline-flex h-6 min-w-6 items-center justify-center rounded-full p-1'
                  >
                    <span
                      aria-hidden='true'
                      className={`h-1.5 rounded-full transition-all ${
                        active
                          ? 'w-7 bg-[var(--action)]'
                          : 'w-2 bg-white/30 group-hover/dot:bg-white/55'
                      }`}
                    />
                  </button>
                );
              })}
            </div>

            <div className='flex items-center gap-1.5'>
              <button
                type='button'
                onClick={handlePrev}
                aria-label='上一张'
                className='inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-black/40 text-[var(--ink-primary)] backdrop-blur-md transition-colors hover:border-white/30 hover:bg-black/60'
              >
                <ChevronLeft className='h-4 w-4' aria-hidden='true' />
              </button>
              <button
                type='button'
                onClick={handleNext}
                aria-label='下一张'
                className='inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-black/40 text-[var(--ink-primary)] backdrop-blur-md transition-colors hover:border-white/30 hover:bg-black/60'
              >
                <ChevronRight className='h-4 w-4' aria-hidden='true' />
              </button>
              <button
                type='button'
                onClick={() => setIsPausedByUser((prev) => !prev)}
                aria-label={isAutoPlayingUI ? '暂停轮播' : '开始轮播'}
                aria-pressed={!isAutoPlayingUI}
                className='inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-black/40 text-[var(--ink-primary)] backdrop-blur-md transition-colors hover:border-white/30 hover:bg-black/60'
              >
                {isAutoPlayingUI ? (
                  <Pause className='h-3.5 w-3.5' aria-hidden='true' />
                ) : (
                  <Play
                    className='h-3.5 w-3.5 fill-current'
                    aria-hidden='true'
                  />
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
