'use client';

import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronDown,
  Heart,
  LoaderCircle,
  Play,
  RefreshCw,
  Search,
  Share2,
  Star,
} from 'lucide-react';
import { motion } from 'motion/react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  deleteFavorite,
  type Favorite,
  getAllFavorites,
  getAllPlayRecords,
  type PlayRecord,
  saveFavorite,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import { saveDetailSourcesCache } from '@/lib/detail-sources-cache';
import {
  type DetailArtResponse,
  mergeDetailWithTmdb,
} from '@/lib/detail-tmdb-merge';
import {
  findMatchingFavoriteKeys,
  splitFavoriteKey,
} from '@/lib/favorite-match';
import {
  INFUSE_FADE_TRANSITION,
  INFUSE_SPRING,
  INFUSE_TAP_SCALE,
} from '@/lib/motion';
import { findLatestMatchingPlayRecord } from '@/lib/play-record-dedupe';
import { matchesPlayTarget } from '@/lib/player/more-sources';
import { isTvboxFirstClient } from '@/lib/tvbox/search-mode';
import type { SearchResult } from '@/lib/types';
import {
  type DoubanCelebrity,
  type DoubanRecommend,
  useDoubanInfo,
} from '@/hooks/useDoubanInfo';

import ExternalImage from '@/components/ExternalImage';
import PageLayout from '@/components/PageLayout';
import ScrollableRow from '@/components/ScrollableRow';
import Toast from '@/components/Toast';
import VideoCard from '@/components/VideoCard';

const EPISODES_PER_PAGE = 50;

function upgradePosterToLarge(url: string): string {
  if (!url) return '';
  return url
    .replace('/s_ratio_poster/', '/l_ratio_poster/')
    .replace('/m_ratio_poster/', '/l_ratio_poster/');
}

function formatRatingsCount(count?: number): string {
  if (!count || count <= 0) return '';
  if (count >= 10000) {
    return `${(count / 10000).toFixed(1).replace(/\.0$/, '')} 万人评价`;
  }
  return `${count} 人评价`;
}

function buildMetaItems(
  detail: {
    genres?: string[];
    year?: string;
    countries?: string[];
    durations?: string[];
    episodes_count?: number;
  },
  resolvedEpisodeCount: number,
  isTv: boolean,
): string[] {
  const items: string[] = [];
  if (detail.genres && detail.genres.length > 0) {
    items.push(detail.genres.slice(0, 2).join(' / '));
  }
  if (detail.year) {
    items.push(detail.year);
  }
  if (detail.countries && detail.countries.length > 0) {
    items.push(detail.countries[0]);
  }
  if (isTv) {
    const epCount = resolvedEpisodeCount || detail.episodes_count || 0;
    if (epCount > 0) {
      items.push(`共 ${epCount} 集`);
    }
  } else if (detail.durations && detail.durations.length > 0) {
    items.push(detail.durations[0]);
  }
  return items;
}

interface CastEntry {
  key: string;
  name: string;
  role: string;
  avatar: string;
}

function buildCastList(
  directors?: DoubanCelebrity[],
  casts?: DoubanCelebrity[],
): CastEntry[] {
  const list: CastEntry[] = [];
  const seen = new Set<string>();

  for (const director of directors || []) {
    if (!director?.name) continue;
    const dedupeKey = `d:${director.id || director.name}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    list.push({
      key: dedupeKey,
      name: director.name,
      role: '导演',
      avatar:
        director.avatars?.medium ||
        director.avatars?.large ||
        director.avatars?.small ||
        '',
    });
  }

  for (const actor of (casts || []).slice(0, 10)) {
    if (!actor?.name) continue;
    const dedupeKey = `c:${actor.id || actor.name}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    list.push({
      key: dedupeKey,
      name: actor.name,
      role: actor.roles?.[0] || '演员',
      avatar:
        actor.avatars?.medium ||
        actor.avatars?.large ||
        actor.avatars?.small ||
        '',
    });
  }

  return list;
}

function DetailSkeleton() {
  return (
    <PageLayout activePath='/detail' hideMobileHeader>
      <div aria-busy='true' aria-label='正在加载影片详情'>
        {/* 手机端 1:1 骨架 */}
        <div className='md:hidden'>
          <div className='relative h-[65svh] w-full bg-[var(--bg-surface)]'>
            <div className='absolute inset-0 image-placeholder-shimmer opacity-50' />
            <div className='absolute inset-x-0 bottom-0 flex flex-col items-center gap-3 px-5 pb-6'>
              <div className='h-8 w-48 animate-pulse rounded-lg bg-white/10' />
              <div className='h-4 w-56 animate-pulse rounded bg-white/[0.07]' />
            </div>
          </div>
          <div className='space-y-4 px-4 pt-2 pb-8'>
            <div className='h-12 w-full animate-pulse rounded-full bg-white/12' />
            <div className='mx-auto h-3.5 w-28 animate-pulse rounded bg-white/[0.07]' />
            <div className='space-y-2 pt-2'>
              <div className='h-3.5 w-full animate-pulse rounded bg-white/[0.06]' />
              <div className='h-3.5 w-11/12 animate-pulse rounded bg-white/[0.06]' />
              <div className='h-3.5 w-2/3 animate-pulse rounded bg-white/[0.06]' />
            </div>
          </div>
        </div>

        {/* 桌面端 1:1 骨架 */}
        <div className='hidden md:block'>
          <div className='relative h-[70vh] min-h-[480px] max-h-[680px] w-full bg-[var(--bg-surface)]'>
            <div className='absolute inset-0 image-placeholder-shimmer opacity-45' />
            <div className='relative z-10 mx-auto flex h-full max-w-7xl flex-col justify-end px-6 lg:px-8 pb-12'>
              <div className='max-w-xl space-y-4'>
                <div className='h-11 w-72 animate-pulse rounded-lg bg-white/10' />
                <div className='h-4 w-64 animate-pulse rounded bg-white/[0.07]' />
                <div className='flex items-center gap-3 pt-1'>
                  <div className='h-11 w-40 animate-pulse rounded-full bg-white/15' />
                  <div className='h-11 w-11 animate-pulse rounded-full bg-white/[0.08]' />
                  <div className='h-11 w-11 animate-pulse rounded-full bg-white/[0.08]' />
                </div>
                <div className='space-y-2 pt-1'>
                  <div className='h-3.5 w-full animate-pulse rounded bg-white/[0.06]' />
                  <div className='h-3.5 w-5/6 animate-pulse rounded bg-white/[0.06]' />
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 下方演职员与推荐骨架 */}
        <div className='mx-auto max-w-7xl space-y-10 px-4 sm:px-6 lg:px-8 py-8'>
          <div className='space-y-4'>
            <div className='h-6 w-24 animate-pulse rounded bg-white/[0.08]' />
            <div className='flex gap-4 overflow-hidden'>
              {Array.from({ length: 8 }).map((_, idx) => (
                <div
                  key={idx}
                  className='flex w-20 shrink-0 flex-col items-center gap-2'
                >
                  <div className='h-16 w-16 animate-pulse rounded-full bg-white/[0.07]' />
                  <div className='h-3 w-14 animate-pulse rounded bg-white/[0.06]' />
                </div>
              ))}
            </div>
          </div>
          <div className='space-y-4'>
            <div className='h-6 w-24 animate-pulse rounded bg-white/[0.08]' />
            <div className='flex gap-4 overflow-hidden'>
              {Array.from({ length: 6 }).map((_, idx) => (
                <div
                  key={idx}
                  className='aspect-[2/3] w-32 sm:w-40 shrink-0 animate-pulse rounded-xl bg-white/[0.06]'
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </PageLayout>
  );
}

export default function DetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const doubanId = typeof params?.id === 'string' ? params.id.trim() : '';
  const searchParams = useSearchParams();
  const queryTitle = searchParams.get('title')?.trim() || '';
  const queryYear = searchParams.get('year')?.trim() || '';
  const queryType = searchParams.get('stype');

  const {
    detail: doubanDetail,
    detailLoading,
    detailError,
    recommends: doubanRecommends,
    recommendsLoading,
    refreshDetail,
  } = useDoubanInfo(doubanId, {
    fetchDetail: Boolean(doubanId),
    fetchComments: false,
    fetchRecommends: Boolean(doubanId),
  });

  // 海报主色（桌面端与手机端降级背景均复用）
  const [dominantColor, setDominantColor] = useState<string | null>(null);
  const [useFallbackPoster, setUseFallbackPoster] = useState(false);

  // TMDB 剧照、中文 logo 与兜底信息
  const [tmdbArt, setTmdbArt] = useState<DetailArtResponse>({
    backdrop: null,
    logo: null,
  });
  const [tmdbLoading, setTmdbLoading] = useState(true);

  const detail = useMemo(
    () => mergeDetailWithTmdb(doubanId, doubanDetail, tmdbArt),
    [doubanId, doubanDetail, tmdbArt],
  );
  const recommends = useMemo<DoubanRecommend[]>(() => {
    if (doubanRecommends.length > 0) return doubanRecommends;
    // TMDB 相似推荐没有豆瓣 id，点击后直接按片名搜索播放
    return (tmdbArt.similar || []).map((item) => ({ id: '', ...item }));
  }, [doubanRecommends, tmdbArt.similar]);
  const [logoFailed, setLogoFailed] = useState(false);
  const [backdropLoaded, setBackdropLoaded] = useState(false);

  // 预搜播放源
  const [matchedSources, setMatchedSources] = useState<SearchResult[]>([]);
  const [sourceSearchState, setSourceSearchState] = useState<
    'idle' | 'searching' | 'done'
  >('idle');
  const [searchRetryNonce, setSearchRetryNonce] = useState(0);

  // 观看进度与收藏状态
  const [playRecords, setPlayRecords] = useState<Record<string, PlayRecord>>(
    {},
  );
  const [favoritesMap, setFavoritesMap] = useState<Record<string, Favorite>>(
    {},
  );
  const [favoriteBusy, setFavoriteBusy] = useState(false);

  // UI 状态
  const [isDescExpanded, setIsDescExpanded] = useState(false);
  const [episodePage, setEpisodePage] = useState(0);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  // 切换作品时重置局部状态
  useEffect(() => {
    setDominantColor(null);
    setUseFallbackPoster(false);
    setTmdbArt({ backdrop: null, logo: null });
    setLogoFailed(false);
    setBackdropLoaded(false);
    setMatchedSources([]);
    setSourceSearchState('idle');
    setIsDescExpanded(false);
    setEpisodePage(0);
  }, [doubanId]);

  // 订阅播放记录与收藏变化
  useEffect(() => {
    let active = true;

    Promise.all([
      getAllPlayRecords().catch((): Record<string, PlayRecord> => ({})),
      getAllFavorites().catch((): Record<string, Favorite> => ({})),
    ]).then(([records, favorites]) => {
      if (!active) return;
      setPlayRecords(records);
      setFavoritesMap(favorites);
    });

    const unsubRecords = subscribeToDataUpdates<Record<string, PlayRecord>>(
      'playRecordsUpdated',
      (next) => setPlayRecords(next),
    );
    const unsubFavs = subscribeToDataUpdates<Record<string, Favorite>>(
      'favoritesUpdated',
      (next) => setFavoritesMap(next),
    );

    return () => {
      active = false;
      unsubRecords();
      unsubFavs();
    };
  }, []);

  const rawPosterUrl =
    detail?.images?.large ||
    detail?.images?.medium ||
    detail?.images?.small ||
    '';
  const largePosterUrl = useMemo(
    () => upgradePosterToLarge(rawPosterUrl),
    [rawPosterUrl],
  );
  const activePosterUrl = useFallbackPoster
    ? rawPosterUrl
    : largePosterUrl || rawPosterUrl;

  // 选出集数最全的一个源用于详情页选集展示
  const primarySource = useMemo(() => {
    if (matchedSources.length === 0) return null;
    return matchedSources.reduce((best, item) =>
      (item.episodes?.length || 0) > (best.episodes?.length || 0) ? item : best,
    );
  }, [matchedSources]);

  const isTv = useMemo(() => {
    if (!detail) return false;
    if (detail.subtype === 'tv') return true;
    if ((detail.episodes_count || 0) > 1 || (detail.seasons_count || 0) > 0) {
      return true;
    }
    return (primarySource?.episodes?.length || 0) > 1;
  }, [detail, primarySource]);

  const mediaType: 'movie' | 'tv' = isTv ? 'tv' : 'movie';

  // 1. 拉取海报主色
  useEffect(() => {
    if (!rawPosterUrl) return;
    const controller = new AbortController();

    fetch(`/api/detail/color?url=${encodeURIComponent(rawPosterUrl)}`, {
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { color?: string | null } | null) => {
        if (data?.color && /^#[0-9a-fA-F]{6}$/.test(data.color)) {
          setDominantColor(data.color);
        }
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, [rawPosterUrl]);

  // 2. 拉取 TMDB 横版剧照与中文 logo
  // 等豆瓣请求结束再查，避免先用 URL 片名、再用豆瓣片名重复请求
  const artTitle = doubanDetail?.title || queryTitle;
  const artYear = doubanDetail?.year || queryYear;
  const doubanSubtype = doubanDetail?.subtype;
  const artType =
    doubanSubtype === 'movie' || doubanSubtype === 'tv'
      ? doubanSubtype
      : queryType === 'movie' || queryType === 'tv'
        ? queryType
        : '';
  useEffect(() => {
    if (detailLoading) return;
    if (!artTitle) {
      setTmdbLoading(false);
      return;
    }
    const controller = new AbortController();
    const qs = new URLSearchParams({ action: 'detail-art', title: artTitle });
    if (artType) qs.set('type', artType);
    if (artYear) qs.set('year', artYear);

    setTmdbLoading(true);
    fetch(`/api/tmdb?${qs.toString()}`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: DetailArtResponse | null) => {
        if (data && typeof data === 'object') {
          setTmdbArt(data);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setTmdbLoading(false);
      });

    return () => controller.abort();
  }, [detailLoading, artTitle, artYear, artType]);

  // 3. 后台预搜播放源
  useEffect(() => {
    if (!detail?.title) return;

    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    setSourceSearchState('searching');
    const title = detail.title.trim();
    const year = detail.year || '';
    const stype =
      detail.subtype === 'tv' || (detail.episodes_count || 0) > 1
        ? 'tv'
        : detail.subtype === 'movie'
          ? 'movie'
          : undefined;

    const params = new URLSearchParams({ q: title });
    if (isTvboxFirstClient()) {
      params.set('exact', '1');
      if (year) params.set('year', year);
      if (stype) params.set('stype', stype);
    }
    fetch('/api/search?' + params, {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { results?: SearchResult[] } | null) => {
        if (controller.signal.aborted) return;
        const rawResults = Array.isArray(data?.results) ? data.results : [];
        const filtered = rawResults.filter((item) =>
          matchesPlayTarget(item, {
            title,
            year,
            searchType: stype,
          }),
        );
        setMatchedSources(filtered);
        setSourceSearchState('done');
      })
      .catch((err) => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setMatchedSources([]);
        setSourceSearchState('done');
      });

    return () => controller.abort();
  }, [
    detail?.title,
    detail?.year,
    detail?.subtype,
    detail?.episodes_count,
    searchRetryNonce,
  ]);

  // 当前作品最新观看记录
  const watchedRecord = useMemo(() => {
    if (!detail?.title) return null;
    return findLatestMatchingPlayRecord(playRecords, {
      title: detail.title,
      year: detail.year,
    });
  }, [detail?.title, detail?.year, playRecords]);

  // 若已有观看进度，默认切到当前集所在的 50 集分页
  useEffect(() => {
    if (!watchedRecord?.index || watchedRecord.index < 1) return;
    setEpisodePage(Math.floor((watchedRecord.index - 1) / EPISODES_PER_PAGE));
  }, [watchedRecord?.index]);

  // 收藏匹配
  const matchedFavoriteKeys = useMemo(() => {
    if (!detail?.title || !doubanId) return [];
    return findMatchingFavoriteKeys(favoritesMap, {
      source: 'douban',
      id: doubanId,
      title: detail.title,
      year: detail.year,
    });
  }, [favoritesMap, doubanId, detail?.title, detail?.year]);

  const isFavorited = matchedFavoriteKeys.length > 0;

  const handleToggleFavorite = useCallback(async () => {
    if (!detail?.title || !doubanId || favoriteBusy) return;
    setFavoriteBusy(true);
    try {
      if (matchedFavoriteKeys.length > 0) {
        await Promise.all(
          matchedFavoriteKeys.map((key) =>
            deleteFavorite(...splitFavoriteKey(key)),
          ),
        );
      } else {
        await saveFavorite('douban', doubanId, {
          title: detail.title,
          source_name: isTv ? '豆瓣剧集' : '豆瓣电影',
          year: detail.year || '',
          cover: rawPosterUrl,
          total_episodes:
            primarySource?.episodes?.length ||
            detail.episodes_count ||
            (isTv ? 2 : 1),
          save_time: Date.now(),
          search_title: detail.title,
        });
      }
    } catch {
      // 忽略异常
    } finally {
      setFavoriteBusy(false);
    }
  }, [
    detail,
    doubanId,
    favoriteBusy,
    matchedFavoriteKeys,
    isTv,
    rawPosterUrl,
    primarySource?.episodes?.length,
  ]);

  const handleBack = useCallback(() => {
    if (typeof window !== 'undefined' && window.history.length > 1) {
      router.back();
    } else {
      router.push('/');
    }
  }, [router]);

  const handleShare = useCallback(async () => {
    if (typeof window === 'undefined') return;
    const shareUrl = window.location.href;
    const shareTitle = detail?.title || 'DecoTV';

    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function'
    ) {
      try {
        await navigator.share({ title: shareTitle, url: shareUrl });
        return;
      } catch (err) {
        // 用户主动取消分享时不提示复制
        if (err instanceof Error && err.name === 'AbortError') return;
      }
    }

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        setToastMessage('链接已复制到剪贴板');
        return;
      }
    } catch {
      // fallback below
    }
    setToastMessage('请从浏览器地址栏复制链接');
  }, [detail?.title]);

  const navigateToPlay = useCallback(
    (episodeIndex?: number) => {
      if (!detail?.title) return;
      const title = detail.title.trim();
      if (matchedSources.length > 0) {
        saveDetailSourcesCache(title, matchedSources, {
          year: detail.year || '',
          searchType: mediaType,
        });
      }

      const qs = new URLSearchParams({
        title,
        prefer: 'true',
      });
      if (detail.year) {
        qs.set('year', detail.year);
      }
      qs.set('stype', mediaType);
      if (typeof episodeIndex === 'number' && episodeIndex >= 0) {
        qs.set('index', String(episodeIndex));
        const label = primarySource?.episodes_titles?.[episodeIndex]?.trim();
        if (label) qs.set('episodeTitle', label);
      }

      router.push(`/play?${qs.toString()}`);
    },
    [
      detail?.title,
      detail?.year,
      matchedSources,
      mediaType,
      router,
      primarySource,
    ],
  );

  // 压暗后的海报主色（保证白字对比度）
  const tintedBackdropColor = dominantColor
    ? `color-mix(in oklab, ${dominantColor} 45%, black)`
    : 'var(--bg-canvas)';

  const totalEpisodes = primarySource?.episodes?.length || 0;
  const episodePageCount = Math.ceil(totalEpisodes / EPISODES_PER_PAGE);
  const episodeStart = episodePage * EPISODES_PER_PAGE;
  const episodeEnd = Math.min(totalEpisodes, episodeStart + EPISODES_PER_PAGE);

  const castList = useMemo(
    () => buildCastList(detail?.directors, detail?.casts),
    [detail?.directors, detail?.casts],
  );

  const metaItems = useMemo(
    () => (detail ? buildMetaItems(detail, totalEpisodes, isTv) : []),
    [detail, totalEpisodes, isTv],
  );

  const noSourcesFound =
    sourceSearchState === 'done' && matchedSources.length === 0;

  const playButtonLabel = useMemo(() => {
    if (noSourcesFound) return '暂无播放源';
    if (watchedRecord) {
      if (isTv || watchedRecord.total_episodes > 1 || watchedRecord.index > 1) {
        return `继续播放 · 第 ${watchedRecord.index} 集`;
      }
      return '继续播放';
    }
    return isTv ? '播放第 1 集' : '播放';
  }, [noSourcesFound, watchedRecord, isTv]);

  const sourceStatusText = useMemo(() => {
    if (sourceSearchState === 'searching' || sourceSearchState === 'idle') {
      return '正在查找播放源';
    }
    if (matchedSources.length > 0) {
      return `${matchedSources.length} 个源可用`;
    }
    return '';
  }, [sourceSearchState, matchedSources.length]);

  const showLogo = Boolean(tmdbArt.logo && !logoFailed);

  if ((detailLoading || tmdbLoading) && !detail) {
    return <DetailSkeleton />;
  }

  if (!detail) {
    return (
      <PageLayout activePath='/detail'>
        <div className='mx-auto flex min-h-[calc(100dvh-10rem)] max-w-md flex-col items-center justify-center px-4 text-center'>
          <div className='w-full rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-8 backdrop-blur-md'>
            <div className='mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-white/[0.04]'>
              <AlertCircle
                className='h-5 w-5 text-[var(--ink-secondary)]'
                aria-hidden='true'
              />
            </div>
            <h1 className='text-lg font-semibold text-[var(--ink-primary)]'>
              无法加载影片详情
            </h1>
            <p className='mt-2 text-sm text-[var(--ink-secondary)]'>
              {detailError?.message || '请检查网络连接或稍后再试'}
            </p>
            <div className='mt-6 flex flex-col gap-2.5'>
              <button
                type='button'
                onClick={() => void refreshDetail()}
                className='btn-action inline-flex h-11 w-full items-center justify-center gap-2 text-sm'
              >
                <RefreshCw className='h-4 w-4' aria-hidden='true' />
                重试
              </button>
              <Link
                href={
                  queryTitle
                    ? `/search?q=${encodeURIComponent(queryTitle)}`
                    : '/search'
                }
                className='inline-flex h-11 w-full items-center justify-center gap-2 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-5 text-sm font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.08]'
              >
                <Search className='h-4 w-4' aria-hidden='true' />
                直接搜索这部片
              </Link>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  const ratingSource =
    (doubanDetail?.rating?.average || 0) > 0 ? '豆瓣' : 'TMDB';
  const ratingValue =
    detail.rating?.average && detail.rating.average > 0
      ? detail.rating.average.toFixed(1)
      : '';
  const ratingsCountLabel = formatRatingsCount(detail.ratings_count);
  const summaryText = detail.summary?.trim() || '';

  return (
    <PageLayout activePath='/detail' hideMobileHeader>
      <div className='w-full'>
        {/* ================= 手机端布局（< md）：Apple TV iOS 详情页 ================= */}
        <div className='md:hidden'>
          {/* 顶部 65svh 全宽竖版海报（延伸至状态栏） */}
          <div className='relative h-[65svh] min-h-[420px] w-full overflow-hidden bg-[var(--bg-canvas)]'>
            {activePosterUrl ? (
              <ExternalImage
                src={activePosterUrl}
                alt={detail.title}
                fill
                priority
                loading='eager'
                fetchPriority='high'
                sizes='100vw'
                onError={() => {
                  if (!useFallbackPoster && largePosterUrl !== rawPosterUrl) {
                    setUseFallbackPoster(true);
                  }
                }}
                className='object-cover object-top'
              />
            ) : (
              <div className='absolute inset-0 bg-[var(--bg-surface)]' />
            )}

            {/* 顶部轻微压暗，确保悬浮按钮可读 */}
            <div
              aria-hidden='true'
              className='pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-black/60 via-black/25 to-transparent'
            />

            {/* 下半部渐变遮罩：透明 -> 压暗后的海报主色 */}
            <div
              aria-hidden='true'
              className='pointer-events-none absolute inset-x-0 bottom-0 h-[58%]'
              style={{
                background: `linear-gradient(to top, ${tintedBackdropColor} 0%, color-mix(in oklab, ${tintedBackdropColor} 78%, transparent) 38%, transparent 100%)`,
              }}
            />

            {/* 悬浮圆形按钮（考虑 safe-area） */}
            <div
              className='absolute inset-x-0 top-0 z-20 flex items-center justify-between px-4'
              style={{
                paddingTop: 'calc(0.75rem + env(safe-area-inset-top, 0px))',
              }}
            >
              <button
                type='button'
                onClick={handleBack}
                aria-label='返回'
                className='inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/15 bg-black/40 text-[var(--ink-primary)] backdrop-blur-md transition-colors active:scale-95 hover:bg-black/55'
              >
                <ArrowLeft className='h-5 w-5' aria-hidden='true' />
              </button>

              <div className='flex items-center gap-2.5'>
                <button
                  type='button'
                  onClick={() => void handleToggleFavorite()}
                  disabled={favoriteBusy}
                  aria-label={isFavorited ? '取消收藏' : '收藏'}
                  aria-pressed={isFavorited}
                  className='inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/15 bg-black/40 text-[var(--ink-primary)] backdrop-blur-md transition-colors active:scale-95 hover:bg-black/55 disabled:opacity-60'
                >
                  <Heart
                    className={`h-5 w-5 ${
                      isFavorited ? 'fill-current text-[var(--action)]' : ''
                    }`}
                    aria-hidden='true'
                  />
                </button>
                <button
                  type='button'
                  onClick={() => void handleShare()}
                  aria-label='分享'
                  className='inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/15 bg-black/40 text-[var(--ink-primary)] backdrop-blur-md transition-colors active:scale-95 hover:bg-black/55'
                >
                  <Share2 className='h-4 w-4' aria-hidden='true' />
                </button>
              </div>
            </div>

            {/* 海报底部居中：中文 Logo 或粗体片名 + 元信息 */}
            <div className='absolute inset-x-0 bottom-0 z-10 flex flex-col items-center px-5 pb-4 text-center'>
              {showLogo ? (
                <div className='relative mb-2 flex h-16 max-w-[260px] items-end justify-center'>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={tmdbArt.logo || ''}
                    alt={detail.title}
                    onError={() => setLogoFailed(true)}
                    className='max-h-16 w-auto max-w-full object-contain drop-shadow-[0_4px_16px_rgba(0,0,0,0.65)]'
                  />
                </div>
              ) : (
                <h1 className='text-2xl font-bold tracking-tight text-[var(--ink-primary)] drop-shadow-[0_2px_12px_rgba(0,0,0,0.6)]'>
                  {detail.title}
                </h1>
              )}
              {showLogo && <h1 className='sr-only'>{detail.title}</h1>}

              {metaItems.length > 0 && (
                <p className='mt-2 text-xs font-medium text-[var(--ink-secondary)] tabular-nums'>
                  {metaItems.join(' · ')}
                </p>
              )}
            </div>
          </div>

          {/* 手机端内容区：主色平滑过渡到 --bg-canvas */}
          <div
            className='px-4 pt-3 pb-6'
            style={{
              background: `linear-gradient(to bottom, ${tintedBackdropColor} 0%, var(--bg-canvas) 220px)`,
            }}
          >
            {/* 宽白色胶囊播放按钮 */}
            <div className='flex items-center gap-2.5'>
              <motion.button
                type='button'
                whileTap={
                  noSourcesFound ? undefined : { scale: INFUSE_TAP_SCALE }
                }
                transition={INFUSE_SPRING}
                disabled={noSourcesFound}
                onClick={() => navigateToPlay()}
                className={`inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-full px-6 text-sm font-semibold transition-opacity ${
                  noSourcesFound
                    ? 'cursor-not-allowed border border-[var(--border-subtle)] bg-white/[0.08] text-[var(--ink-muted)]'
                    : 'btn-action'
                }`}
              >
                {!noSourcesFound && (
                  <Play className='h-4 w-4 fill-current' aria-hidden='true' />
                )}
                <span>{playButtonLabel}</span>
              </motion.button>

              {noSourcesFound && (
                <button
                  type='button'
                  onClick={() => setSearchRetryNonce((n) => n + 1)}
                  className='inline-flex h-12 shrink-0 items-center justify-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-white/[0.06] px-4 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/[0.1]'
                >
                  <RefreshCw className='h-3.5 w-3.5' aria-hidden='true' />
                  重新搜索
                </button>
              )}
            </div>

            {/* 播放源状态 */}
            {sourceStatusText && (
              <p className='mt-2.5 flex items-center justify-center gap-1.5 text-xs text-[var(--ink-secondary)] tabular-nums'>
                {sourceSearchState === 'searching' && (
                  <LoaderCircle
                    className='h-3.5 w-3.5 animate-spin text-[var(--accent)]'
                    aria-hidden='true'
                  />
                )}
                <span>{sourceStatusText}</span>
              </p>
            )}

            {/* 简介（默认 3 行 + 更多展开） */}
            {summaryText && (
              <div className='mt-4'>
                <p
                  className={`text-sm leading-relaxed text-[var(--ink-secondary)] whitespace-pre-line ${
                    isDescExpanded ? '' : 'line-clamp-3'
                  }`}
                >
                  {summaryText}
                </p>
                {summaryText.length > 75 && (
                  <button
                    type='button'
                    onClick={() => setIsDescExpanded((prev) => !prev)}
                    className='mt-1.5 inline-flex items-center gap-0.5 text-xs font-medium text-[var(--ink-primary)]'
                  >
                    <span>{isDescExpanded ? '收起' : '更多'}</span>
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

            {/* 豆瓣评分与评分人数 */}
            {(ratingValue || ratingsCountLabel) && (
              <div className='mt-3.5 flex items-center gap-2 text-xs text-[var(--ink-secondary)] tabular-nums'>
                {ratingValue && (
                  <span className='inline-flex items-center gap-1 font-semibold text-[var(--ink-primary)]'>
                    <Star
                      className='h-3.5 w-3.5 fill-amber-400 text-amber-400'
                      aria-hidden='true'
                    />
                    {ratingSource} {ratingValue}
                  </span>
                )}
                {ratingValue && ratingsCountLabel && (
                  <span aria-hidden='true' className='text-[var(--ink-muted)]'>
                    ·
                  </span>
                )}
                {ratingsCountLabel && (
                  <span className='text-[var(--ink-muted)]'>
                    {ratingsCountLabel}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* ================= 桌面端布局（≥ md）：全宽 70vh 电影剧照 ================= */}
        <div className='hidden md:block'>
          <section className='relative -mt-[4.5rem] h-[70vh] min-h-[500px] max-h-[680px] w-full overflow-hidden bg-[var(--bg-canvas)]'>
            {/* 降级底层：模糊放大海报 + 主色氛围 */}
            {activePosterUrl && (
              <ExternalImage
                src={activePosterUrl}
                alt=''
                aria-hidden='true'
                fill
                priority
                loading='eager'
                sizes='100vw'
                className='scale-110 object-cover object-center opacity-50 blur-3xl'
              />
            )}
            <div
              aria-hidden='true'
              className='pointer-events-none absolute inset-0'
              style={{
                background: `radial-gradient(ellipse 75% 70% at 75% 30%, color-mix(in oklab, ${tintedBackdropColor} 65%, transparent), var(--bg-canvas))`,
              }}
            />

            {/* TMDB 横版剧照（加载完成后淡入） */}
            {tmdbArt.backdrop && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: backdropLoaded ? 1 : 0 }}
                transition={INFUSE_FADE_TRANSITION}
                className='absolute inset-0'
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={tmdbArt.backdrop}
                  alt={detail.title}
                  fetchPriority='high'
                  onLoad={() => setBackdropLoaded(true)}
                  className='h-full w-full object-cover object-center'
                />
              </motion.div>
            )}

            {/* 左侧与底部暗色渐层遮罩 */}
            <div
              aria-hidden='true'
              className='pointer-events-none absolute inset-0 bg-gradient-to-t from-[#0b0c0f] via-[#0b0c0f]/55 to-black/25'
            />
            <div
              aria-hidden='true'
              className='pointer-events-none absolute inset-0 bg-gradient-to-r from-[#0b0c0f]/95 via-[#0b0c0f]/55 to-transparent'
            />

            {/* 左下角前景内容 */}
            <div className='relative z-10 mx-auto flex h-full max-w-7xl flex-col justify-end px-6 lg:px-8 pt-24 pb-12'>
              <div className='max-w-2xl space-y-4'>
                {showLogo ? (
                  <div className='relative flex h-20 max-w-[360px] items-end'>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={tmdbArt.logo || ''}
                      alt={detail.title}
                      onError={() => setLogoFailed(true)}
                      className='max-h-20 w-auto max-w-full object-contain drop-shadow-[0_6px_24px_rgba(0,0,0,0.65)]'
                    />
                  </div>
                ) : (
                  <h1 className='text-4xl lg:text-5xl font-bold tracking-tight text-[var(--ink-primary)] drop-shadow-[0_2px_16px_rgba(0,0,0,0.5)]'>
                    {detail.title}
                  </h1>
                )}
                {showLogo && <h1 className='sr-only'>{detail.title}</h1>}

                {/* 元信息 + 豆瓣评分 */}
                <div className='flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-[var(--ink-secondary)] tabular-nums'>
                  {ratingValue && (
                    <span className='inline-flex items-center gap-1 font-semibold text-[var(--ink-primary)]'>
                      <Star
                        className='h-4 w-4 fill-amber-400 text-amber-400'
                        aria-hidden='true'
                      />
                      {ratingValue}
                    </span>
                  )}
                  {ratingsCountLabel && (
                    <span className='text-xs text-[var(--ink-muted)]'>
                      ({ratingsCountLabel})
                    </span>
                  )}
                  {(ratingValue || ratingsCountLabel) &&
                    metaItems.length > 0 && (
                      <span
                        aria-hidden='true'
                        className='text-[var(--ink-muted)]'
                      >
                        ·
                      </span>
                    )}
                  {metaItems.length > 0 && <span>{metaItems.join(' · ')}</span>}
                </div>

                {/* 操作按钮与源数量 */}
                <div className='flex flex-wrap items-center gap-3 pt-1'>
                  <motion.button
                    type='button'
                    whileTap={
                      noSourcesFound ? undefined : { scale: INFUSE_TAP_SCALE }
                    }
                    transition={INFUSE_SPRING}
                    disabled={noSourcesFound}
                    onClick={() => navigateToPlay()}
                    className={`inline-flex h-11 min-w-[168px] items-center justify-center gap-2 rounded-full px-7 text-sm font-semibold transition-opacity ${
                      noSourcesFound
                        ? 'cursor-not-allowed border border-[var(--border-subtle)] bg-white/[0.08] text-[var(--ink-muted)]'
                        : 'btn-action'
                    }`}
                  >
                    {!noSourcesFound && (
                      <Play
                        className='h-4 w-4 fill-current'
                        aria-hidden='true'
                      />
                    )}
                    <span>{playButtonLabel}</span>
                  </motion.button>

                  {noSourcesFound && (
                    <button
                      type='button'
                      onClick={() => setSearchRetryNonce((n) => n + 1)}
                      className='inline-flex h-11 items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-white/[0.06] px-4 text-sm font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/[0.12]'
                    >
                      <RefreshCw className='h-4 w-4' aria-hidden='true' />
                      重新搜索
                    </button>
                  )}

                  <button
                    type='button'
                    onClick={() => void handleToggleFavorite()}
                    disabled={favoriteBusy}
                    aria-label={isFavorited ? '取消收藏' : '收藏'}
                    aria-pressed={isFavorited}
                    className='inline-flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border-strong)] bg-white/[0.06] text-[var(--ink-primary)] backdrop-blur-md transition-colors hover:bg-white/[0.12] disabled:opacity-60'
                  >
                    <Heart
                      className={`h-4 w-4 ${
                        isFavorited ? 'fill-current text-[var(--action)]' : ''
                      }`}
                      aria-hidden='true'
                    />
                  </button>

                  <button
                    type='button'
                    onClick={() => void handleShare()}
                    aria-label='分享'
                    className='inline-flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border-strong)] bg-white/[0.06] text-[var(--ink-primary)] backdrop-blur-md transition-colors hover:bg-white/[0.12]'
                  >
                    <Share2 className='h-4 w-4' aria-hidden='true' />
                  </button>

                  {sourceStatusText && (
                    <span className='inline-flex items-center gap-1.5 pl-1 text-xs text-[var(--ink-secondary)] tabular-nums'>
                      {sourceSearchState === 'searching' && (
                        <LoaderCircle
                          className='h-3.5 w-3.5 animate-spin text-[var(--accent)]'
                          aria-hidden='true'
                        />
                      )}
                      {sourceStatusText}
                    </span>
                  )}
                </div>

                {/* 桌面端简介（3 行可展开） */}
                {summaryText && (
                  <div className='pt-1'>
                    <p
                      className={`text-sm leading-relaxed text-[var(--ink-secondary)] whitespace-pre-line ${
                        isDescExpanded ? '' : 'line-clamp-3'
                      }`}
                    >
                      {summaryText}
                    </p>
                    {summaryText.length > 90 && (
                      <button
                        type='button'
                        onClick={() => setIsDescExpanded((prev) => !prev)}
                        className='mt-1.5 inline-flex items-center gap-0.5 text-xs font-medium text-[var(--ink-primary)] hover:opacity-85'
                      >
                        <span>{isDescExpanded ? '收起' : '更多'}</span>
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
              </div>
            </div>
          </section>
        </div>

        {/* ================= 下方公共内容区（两端相同） ================= */}
        <div className='mx-auto max-w-7xl space-y-10 px-4 sm:px-6 lg:px-8 pt-2 md:pt-8 pb-14'>
          {/* 1. 选集（仅剧集且预搜到播放源后显示） */}
          {isTv && totalEpisodes > 1 && (
            <section aria-label='选集'>
              <div className='mb-4 flex flex-wrap items-center justify-between gap-3'>
                <div className='flex items-baseline gap-2.5'>
                  <h2 className='text-lg sm:text-xl font-semibold tracking-tight text-[var(--ink-primary)]'>
                    选集
                  </h2>
                  <span className='text-xs text-[var(--ink-muted)] tabular-nums'>
                    共 {totalEpisodes} 集
                  </span>
                </div>

                {episodePageCount > 1 && (
                  <div className='flex items-center gap-1.5 overflow-x-auto no-scrollbar'>
                    {Array.from({ length: episodePageCount }).map((_, idx) => {
                      const rangeStart = idx * EPISODES_PER_PAGE + 1;
                      const rangeEnd = Math.min(
                        totalEpisodes,
                        (idx + 1) * EPISODES_PER_PAGE,
                      );
                      const isActive = idx === episodePage;
                      return (
                        <button
                          key={idx}
                          type='button'
                          onClick={() => setEpisodePage(idx)}
                          className={`h-8 shrink-0 rounded-full px-3 text-xs font-medium tabular-nums transition-colors ${
                            isActive
                              ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                              : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
                          }`}
                        >
                          {rangeStart}-{rangeEnd}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className='grid grid-cols-5 gap-2 sm:grid-cols-8 md:grid-cols-10 lg:grid-cols-12'>
                {Array.from(
                  { length: episodeEnd - episodeStart },
                  (_, offset) => {
                    const epIndex = episodeStart + offset;
                    const epNumber = epIndex + 1;
                    const epLabel =
                      primarySource?.episodes_titles?.[epIndex]?.trim() ||
                      String(epNumber).padStart(2, '0');
                    const isCurrent = watchedRecord?.index === epNumber;
                    const isWatched =
                      Boolean(watchedRecord?.index) &&
                      epNumber < (watchedRecord?.index || 0);

                    return (
                      <motion.button
                        key={epIndex}
                        type='button'
                        whileTap={{ scale: INFUSE_TAP_SCALE }}
                        transition={INFUSE_SPRING}
                        // 点正在看的那一集按续播进度继续，不从头播
                        onClick={() =>
                          navigateToPlay(isCurrent ? undefined : epIndex)
                        }
                        aria-current={isCurrent ? 'true' : undefined}
                        className={`relative flex h-10 items-center justify-center rounded-xl px-2 text-xs sm:text-sm tabular-nums transition-colors ${
                          isCurrent
                            ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                            : isWatched
                              ? 'border border-[var(--border-subtle)] bg-white/[0.03] text-[var(--ink-muted)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
                              : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-white/[0.08]'
                        }`}
                      >
                        <span className='truncate'>{epLabel}</span>
                        {isWatched && (
                          <Check
                            className='absolute top-1 right-1 h-2.5 w-2.5 text-[var(--accent)]'
                            aria-label='已观看'
                          />
                        )}
                      </motion.button>
                    );
                  },
                )}
              </div>
            </section>
          )}

          {/* 2. 演职人员 */}
          {castList.length > 0 && (
            <section aria-label='演职人员'>
              <h2 className='mb-4 text-lg sm:text-xl font-semibold tracking-tight text-[var(--ink-primary)]'>
                演职人员
              </h2>
              <ScrollableRow>
                {castList.map((person) => (
                  <div
                    key={person.key}
                    className='flex w-20 sm:w-24 shrink-0 flex-col items-center text-center'
                  >
                    <div className='relative h-16 w-16 sm:h-20 sm:w-20 overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]'>
                      {person.avatar ? (
                        <ExternalImage
                          src={person.avatar}
                          alt={person.name}
                          fill
                          sizes='80px'
                          className='object-cover object-top'
                        />
                      ) : (
                        <div className='flex h-full w-full items-center justify-center text-base font-medium text-[var(--ink-muted)]'>
                          {person.name.slice(0, 1)}
                        </div>
                      )}
                    </div>
                    <p className='mt-2 w-full truncate text-xs sm:text-sm font-medium text-[var(--ink-primary)]'>
                      {person.name}
                    </p>
                    <p className='w-full truncate text-[11px] text-[var(--ink-muted)]'>
                      {person.role}
                    </p>
                  </div>
                ))}
              </ScrollableRow>
            </section>
          )}

          {/* 3. 相似推荐 */}
          {(recommendsLoading || recommends.length > 0) && (
            <section aria-label='相似推荐'>
              <h2 className='mb-4 text-lg sm:text-xl font-semibold tracking-tight text-[var(--ink-primary)]'>
                相似推荐
              </h2>
              <ScrollableRow>
                {recommendsLoading && recommends.length === 0
                  ? Array.from({ length: 6 }).map((_, idx) => (
                      <div
                        key={idx}
                        className='aspect-[2/3] w-32 sm:w-40 shrink-0 animate-pulse rounded-xl bg-white/[0.06]'
                      />
                    ))
                  : recommends.map((item) => {
                      const recDoubanId = Number(item.id);
                      return (
                        <div
                          key={item.id || item.title}
                          className='w-32 sm:w-40 shrink-0'
                        >
                          <VideoCard
                            title={item.title}
                            poster={item.poster || ''}
                            douban_id={
                              Number.isFinite(recDoubanId) && recDoubanId > 0
                                ? recDoubanId
                                : undefined
                            }
                            rate={item.rate}
                            year={item.year}
                            from='douban'
                            type={mediaType}
                          />
                        </div>
                      );
                    })}
              </ScrollableRow>
            </section>
          )}
        </div>
      </div>

      {toastMessage && (
        <Toast
          message={toastMessage}
          type='success'
          duration={2400}
          onClose={() => setToastMessage(null)}
        />
      )}
    </PageLayout>
  );
}
