'use client';

import { useEffect, useMemo, useState } from 'react';

import { generateCacheKey, globalCache } from '@/lib/unified-cache';
import { type DoubanCelebrity, useDoubanInfo } from '@/hooks/useDoubanInfo';

export interface TmdbSupplementDetail {
  title: string;
  originalTitle?: string;
  overview?: string;
  tagline?: string;
  rating?: number;
  releaseDate?: string;
  status?: string;
  genres: string[];
  countries: string[];
  languages: string[];
  year?: string;
  durations: string[];
  seasons?: number;
  episodes?: number;
  directors: DoubanCelebrity[];
  casts: DoubanCelebrity[];
}

export function normalizeMetadataTitle(value: string): string {
  return value
    .replace(/[：:]/g, ' ')
    .replace(/[（）()【】[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function extractMetadataYear(value?: string): string {
  const match = (value || '').match(/\b(19|20)\d{2}\b/);
  return match ? match[0] : '';
}

export function isMetadataTitleMatch(source: string, target: string): boolean {
  if (!source || !target) {
    return false;
  }

  return (
    source === target || source.includes(target) || target.includes(source)
  );
}

function buildTmdbImageProxyUrl(
  path?: string | null,
  size = 'w185',
): string | undefined {
  if (!path) {
    return undefined;
  }

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const rawUrl = `https://image.tmdb.org/t/p/${size}${normalizedPath}`;
  return `/api/image-proxy?url=${encodeURIComponent(rawUrl)}`;
}

function mapTmdbCelebrity(
  id: number,
  name: string,
  profilePath?: string | null,
  roles?: string[],
): DoubanCelebrity {
  return {
    id: String(id),
    name,
    avatars: profilePath
      ? {
          small: buildTmdbImageProxyUrl(profilePath, 'w92') || '',
          medium: buildTmdbImageProxyUrl(profilePath, 'w185') || '',
          large: buildTmdbImageProxyUrl(profilePath, 'w300') || '',
        }
      : undefined,
    roles,
  };
}

interface UsePlayMetadataOptions {
  initialDoubanId: number;
  initialTmdbId: number;
  title: string;
  year: string;
  fallbackOverview?: string;
}

export function usePlayMetadata({
  initialDoubanId,
  initialTmdbId,
  title,
  year,
  fallbackOverview,
}: UsePlayMetadataOptions) {
  const normalizedTitle = useMemo(() => normalizeMetadataTitle(title), [title]);
  const normalizedYear = useMemo(() => extractMetadataYear(year), [year]);
  const fallbackSummary = (fallbackOverview || '').trim();

  const [resolvedDoubanId, setResolvedDoubanId] = useState(initialDoubanId);
  const [, setIsSearching] = useState(false);
  const [resolvedTmdbId, setResolvedTmdbId] = useState(initialTmdbId);
  const [tmdbType, setTmdbType] = useState<'movie' | 'tv'>('movie');
  const [tmdbEnabled, setTmdbEnabled] = useState(false);
  const [tmdbLoading, setTmdbLoading] = useState(false);
  const [tmdbDetail, setTmdbDetail] = useState<TmdbSupplementDetail | null>(
    null,
  );

  useEffect(() => {
    const doubanIdCacheKey = generateCacheKey('douban-resolved-id', {
      title: normalizedTitle,
      year: normalizedYear,
    });

    if (initialDoubanId > 0 || !normalizedTitle) {
      setResolvedDoubanId(initialDoubanId);
      if (initialDoubanId > 0 && normalizedTitle) {
        globalCache.set(doubanIdCacheKey, initialDoubanId, 7 * 24 * 60 * 60);
      }
      return;
    }

    const cachedDoubanId = globalCache.get<number>(doubanIdCacheKey);
    if (cachedDoubanId && cachedDoubanId > 0) {
      setResolvedDoubanId(cachedDoubanId);
      return;
    }

    const searchDoubanId = async () => {
      setIsSearching(true);
      try {
        const response = await fetch(
          `/api/douban/proxy?path=movie/search&q=${encodeURIComponent(title.trim())}&count=5`,
        );
        if (!response.ok) {
          return;
        }

        const data = (await response.json()) as {
          subjects?: Array<{ title: string; year?: string; id?: string }>;
        };
        const subjects = data.subjects || [];
        const matchedSubject =
          subjects.find((subject) => {
            const subjectTitle = normalizeMetadataTitle(subject.title);
            const subjectYear = extractMetadataYear(subject.year);
            const titleMatch = isMetadataTitleMatch(
              subjectTitle,
              normalizedTitle,
            );
            const yearMatch =
              !normalizedYear || !subjectYear || subjectYear === normalizedYear;
            return titleMatch && yearMatch;
          }) || subjects[0];

        if (matchedSubject?.id) {
          const foundId = parseInt(matchedSubject.id, 10);
          if (Number.isFinite(foundId) && foundId > 0) {
            setResolvedDoubanId(foundId);
            globalCache.set(doubanIdCacheKey, foundId, 7 * 24 * 60 * 60);
          }
        }
      } catch {
        // 豆瓣搜索失败时静默降级。
      } finally {
        setIsSearching(false);
      }
    };

    void searchDoubanId();
  }, [initialDoubanId, normalizedTitle, normalizedYear, title]);

  useEffect(() => {
    const tmdbIdCacheKey = generateCacheKey('tmdb-resolved-id', {
      title: normalizedTitle,
      year: normalizedYear,
    });

    if (!normalizedTitle) {
      setResolvedTmdbId(initialTmdbId > 0 ? initialTmdbId : 0);
      return;
    }

    if (initialTmdbId > 0) {
      setResolvedTmdbId(initialTmdbId);
      setTmdbEnabled(true);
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
        const response = await fetch(
          `/api/tmdb?action=search&type=multi&query=${encodeURIComponent(title.trim())}`,
        );

        if (!response.ok) {
          if (response.status === 400) {
            setTmdbEnabled(false);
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
            const itemTitle = normalizeMetadataTitle(
              item.title || item.name || '',
            );
            const itemYear = extractMetadataYear(
              item.release_date || item.first_air_date,
            );
            const titleMatch = isMetadataTitleMatch(itemTitle, normalizedTitle);
            const yearMatch =
              !normalizedYear || !itemYear || itemYear === normalizedYear;
            return titleMatch && yearMatch;
          }) || list[0];

        setResolvedTmdbId(target.id);
        setTmdbType(target.media_type);
        globalCache.set(
          tmdbIdCacheKey,
          { id: target.id, type: target.media_type },
          7 * 24 * 60 * 60,
        );
      } catch {
        // TMDB 搜索失败时静默降级。
      }
    };

    void searchTmdb();
  }, [initialTmdbId, normalizedTitle, normalizedYear, title, tmdbType]);

  useEffect(() => {
    if (!tmdbEnabled || !resolvedTmdbId || resolvedTmdbId <= 0) {
      setTmdbDetail(null);
      return;
    }

    let cancelled = false;

    const fetchTmdbDetail = async () => {
      setTmdbLoading(true);
      try {
        const [detailResponse, creditsResponse] = await Promise.all([
          fetch(
            `/api/tmdb?action=detail&type=${tmdbType}&id=${resolvedTmdbId}`,
          ),
          fetch(
            `/api/tmdb?action=credits&type=${tmdbType}&id=${resolvedTmdbId}`,
          ),
        ]);

        if (!detailResponse.ok) {
          if (!cancelled) {
            setTmdbDetail(null);
          }
          return;
        }

        const data = (await detailResponse.json()) as {
          title?: string;
          name?: string;
          original_title?: string;
          original_name?: string;
          overview?: string;
          tagline?: string;
          vote_average?: number;
          genres?: Array<{ name: string }>;
          production_countries?: Array<{ name: string }>;
          spoken_languages?: Array<{ name: string }>;
          release_date?: string;
          first_air_date?: string;
          runtime?: number;
          episode_run_time?: number[];
          number_of_seasons?: number;
          number_of_episodes?: number;
          status?: string;
        };
        const credits = creditsResponse.ok
          ? ((await creditsResponse.json()) as {
              cast?: Array<{
                id: number;
                name?: string;
                character?: string;
                profile_path?: string | null;
              }>;
              crew?: Array<{
                id: number;
                name?: string;
                job?: string;
                department?: string;
                profile_path?: string | null;
              }>;
            })
          : null;

        const durations: string[] = [];
        if (typeof data.runtime === 'number' && data.runtime > 0) {
          durations.push(`${data.runtime} 分钟`);
        }
        if (
          Array.isArray(data.episode_run_time) &&
          data.episode_run_time.length > 0
        ) {
          durations.push(
            ...data.episode_run_time
              .filter((item) => typeof item === 'number' && item > 0)
              .map((item) => `${item} 分钟 / 集`),
          );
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

        const directors =
          credits?.crew
            ?.filter(
              (item) =>
                Boolean(item.name) &&
                (item.job === 'Director' ||
                  item.job === 'Series Director' ||
                  item.department === 'Directing'),
            )
            .slice(0, 8)
            .map((item) =>
              mapTmdbCelebrity(
                item.id,
                item.name || '',
                item.profile_path,
                item.job ? [item.job] : ['导演'],
              ),
            ) || [];
        const casts =
          credits?.cast
            ?.filter((item) => Boolean(item.name))
            .slice(0, 16)
            .map((item) =>
              mapTmdbCelebrity(
                item.id,
                item.name || '',
                item.profile_path,
                item.character ? [item.character] : ['演员'],
              ),
            ) || [];

        if (cancelled) {
          return;
        }

        setTmdbDetail({
          title: data.title || data.name || title,
          originalTitle:
            data.original_title?.trim() || data.original_name?.trim() || '',
          overview: data.overview?.trim() || '',
          tagline: data.tagline?.trim() || '',
          rating:
            typeof data.vote_average === 'number' && data.vote_average > 0
              ? data.vote_average
              : undefined,
          releaseDate: data.release_date || data.first_air_date || '',
          status: data.status?.trim() || '',
          genres: (data.genres || []).map((item) => item.name).filter(Boolean),
          countries: (data.production_countries || [])
            .map((item) => item.name)
            .filter(Boolean),
          languages: (data.spoken_languages || [])
            .map((item) => item.name)
            .filter(Boolean),
          year: extractMetadataYear(data.release_date || data.first_air_date),
          durations: Array.from(new Set(durations)),
          seasons: data.number_of_seasons,
          episodes: data.number_of_episodes,
          directors,
          casts,
        });
      } catch {
        if (!cancelled) {
          setTmdbDetail(null);
        }
      } finally {
        if (!cancelled) {
          setTmdbLoading(false);
        }
      }
    };

    void fetchTmdbDetail();
    return () => {
      cancelled = true;
    };
  }, [resolvedTmdbId, title, tmdbEnabled, tmdbType]);

  const {
    detail: doubanDetail,
    comments,
    recommends,
    detailLoading,
    commentsLoading,
    recommendsLoading,
    commentsTotal,
  } = useDoubanInfo(resolvedDoubanId > 0 ? resolvedDoubanId : null);

  const primarySummary = (doubanDetail?.summary || '').trim();
  const tmdbSummary = (tmdbDetail?.overview || '').trim();

  const mergedDetail = useMemo(() => {
    if (doubanDetail) {
      return {
        ...doubanDetail,
        title: doubanDetail.title || tmdbDetail?.title || title,
        original_title:
          doubanDetail.original_title || tmdbDetail?.originalTitle || '',
        genres:
          doubanDetail.genres && doubanDetail.genres.length > 0
            ? doubanDetail.genres
            : tmdbDetail?.genres,
        countries:
          doubanDetail.countries && doubanDetail.countries.length > 0
            ? doubanDetail.countries
            : tmdbDetail?.countries,
        durations:
          doubanDetail.durations && doubanDetail.durations.length > 0
            ? doubanDetail.durations
            : tmdbDetail?.durations,
        directors:
          doubanDetail.directors && doubanDetail.directors.length > 0
            ? doubanDetail.directors
            : tmdbDetail?.directors,
        casts:
          doubanDetail.casts && doubanDetail.casts.length > 0
            ? doubanDetail.casts
            : tmdbDetail?.casts,
        summary: primarySummary || fallbackSummary || tmdbSummary,
      };
    }

    return {
      id: String(resolvedTmdbId || title || 'fallback'),
      title: tmdbDetail?.title || title,
      original_title: tmdbDetail?.originalTitle || '',
      year: tmdbDetail?.year || normalizedYear || year,
      summary: fallbackSummary || tmdbSummary,
      genres: tmdbDetail?.genres || [],
      countries: tmdbDetail?.countries || [],
      durations: tmdbDetail?.durations || [],
      directors: tmdbDetail?.directors || [],
      casts: tmdbDetail?.casts || [],
      rating: tmdbDetail?.rating
        ? {
            max: 10,
            average: tmdbDetail.rating,
            stars: '',
            min: 0,
          }
        : undefined,
    };
  }, [
    doubanDetail,
    fallbackSummary,
    normalizedYear,
    primarySummary,
    resolvedTmdbId,
    title,
    tmdbDetail,
    tmdbSummary,
    year,
  ]);

  const primarySummaryLabel = primarySummary
    ? '豆瓣简介'
    : tmdbSummary && !fallbackSummary
      ? 'TMDB 简介'
      : '简介';
  const secondarySummary =
    tmdbSummary && tmdbSummary !== (primarySummary || fallbackSummary || '')
      ? tmdbSummary
      : undefined;
  const showMetaLoading =
    (detailLoading || tmdbLoading) &&
    !primarySummary &&
    !fallbackSummary &&
    !tmdbSummary;

  return {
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
  };
}
