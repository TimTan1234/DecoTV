import { NextRequest, NextResponse } from 'next/server';

import {
  isTmdbEnabled,
  TmdbError,
  tmdbGetCredits,
  tmdbGetEpisodeDetail,
  tmdbGetImages,
  tmdbGetMovieDetail,
  tmdbGetSimilar,
  tmdbGetTvDetail,
  tmdbSearch,
  toTmdbPosterUrl,
} from '@/lib/tmdb';
import type {
  TmdbMovieDetail,
  TmdbSearchMediaResult,
  TmdbTvDetail,
} from '@/lib/tmdb.types';
import {
  findMatchingTmdbResult,
  matchTmdbSpotlightResult,
} from '@/lib/tmdb-spotlight';

export const runtime = 'nodejs';

type SearchType = 'movie' | 'tv' | 'multi';
type DetailType = 'movie' | 'tv';

function mapTmdbError(error: unknown): {
  status: number;
  error: string;
  details?: string;
} {
  if (error instanceof TmdbError) {
    if (error.code === 'disabled') {
      return { status: 400, error: 'TMDB 未启用' };
    }

    if (error.code === 'timeout') {
      return {
        status: 504,
        error: 'TMDB 请求超时',
        details: '请检查网络或代理配置',
      };
    }

    if (error.code === 'network') {
      return {
        status: 502,
        error: '无法连接到 TMDB',
        details: '请检查网络或代理配置',
      };
    }

    return {
      status: error.status || 502,
      error: 'TMDB 服务暂时不可用',
    };
  }

  return {
    status: 500,
    error: 'TMDB 请求失败',
  };
}

function parsePositiveInt(value: string | null): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }

  return Math.floor(parsed);
}

function isSearchType(value: string | null): value is SearchType {
  return value === 'movie' || value === 'tv' || value === 'multi';
}

function isDetailType(value: string | null): value is DetailType {
  return value === 'movie' || value === 'tv';
}

interface DetailPerson {
  name: string;
  role: string;
  avatar: string;
}

/**
 * 详情页用的 TMDB 资料：剧照和中文 logo 一直用；豆瓣失败或缺字段时，
 * 其余字段用来兜底（简介、海报、演职人员、相似推荐等）。
 */
interface DetailArtData {
  backdrop: string | null;
  logo: string | null;
  type?: 'movie' | 'tv';
  title?: string;
  year?: string;
  overview?: string;
  poster?: string;
  genres?: string[];
  countries?: string[];
  rating?: number;
  runtime?: string;
  episodes?: number;
  directors?: DetailPerson[];
  cast?: DetailPerson[];
  similar?: Array<{
    title: string;
    poster: string;
    year: string;
    rate: string;
  }>;
}

async function findTmdbMatch(
  title: string,
  year: string,
  type: 'movie' | 'tv' | null,
) {
  const types: Array<'movie' | 'tv'> = type ? [type] : ['movie', 'tv'];
  for (const candidate of types) {
    const result = await tmdbSearch(candidate, title, 1);
    const matched = findMatchingTmdbResult(
      result.results || [],
      candidate,
      year,
    );
    if (matched) return { matched, type: candidate };
  }
  return null;
}

function pickYear(date?: string): string {
  return /^\d{4}/.test(date || '') ? (date as string).slice(0, 4) : '';
}

interface DetailArtCacheEntry {
  value: DetailArtData;
  expiresAt: number;
}

const DETAIL_ART_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DETAIL_ART_CACHE_MAX_SIZE = 500;
const detailArtCache = new Map<string, DetailArtCacheEntry>();

function getDetailArtCache(key: string): DetailArtData | undefined {
  const entry = detailArtCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    detailArtCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function setDetailArtCache(key: string, value: DetailArtData): void {
  if (detailArtCache.has(key)) {
    detailArtCache.delete(key);
  } else if (detailArtCache.size >= DETAIL_ART_CACHE_MAX_SIZE) {
    const oldestKey = detailArtCache.keys().next().value;
    if (oldestKey !== undefined) {
      detailArtCache.delete(oldestKey);
    }
  }
  detailArtCache.set(key, {
    value,
    expiresAt: Date.now() + DETAIL_ART_CACHE_TTL_MS,
  });
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const action = (searchParams.get('action') || '').trim();

  if (action === 'detail-art') {
    const title = (searchParams.get('title') || '').trim();
    const year = (searchParams.get('year') || '').trim();
    const rawType = searchParams.get('type');
    // type 可省略：豆瓣失败时详情页不一定知道是电影还是剧集，两种都试
    const type = isDetailType(rawType) ? rawType : null;

    if (!title) {
      return NextResponse.json({ error: 'title 不能为空' }, { status: 400 });
    }

    const responseHeaders = {
      'Cache-Control': 'private, max-age=86400',
    };

    if (!(await isTmdbEnabled())) {
      return NextResponse.json({}, { status: 200, headers: responseHeaders });
    }

    const cacheKey = `${type || 'auto'}|${title.toLowerCase()}|${year}`;
    const cached = getDetailArtCache(cacheKey);
    if (cached !== undefined) {
      return NextResponse.json(cached, {
        status: 200,
        headers: responseHeaders,
      });
    }

    try {
      const found = await findTmdbMatch(title, year, type);
      if (!found) {
        const emptyArt: DetailArtData = { backdrop: null, logo: null };
        setDetailArtCache(cacheKey, emptyArt);
        return NextResponse.json(emptyArt, {
          status: 200,
          headers: responseHeaders,
        });
      }

      const { matched, type: mediaType } = found;
      // 剧照/logo 之外的请求失败不影响主体，按空处理
      const [images, detail, credits, similar] = await Promise.all([
        tmdbGetImages(mediaType, matched.id, {
          includeImageLanguage: 'zh,null',
        }),
        (mediaType === 'movie'
          ? tmdbGetMovieDetail(matched.id)
          : tmdbGetTvDetail(matched.id)
        ).catch(() => null),
        tmdbGetCredits(mediaType, matched.id).catch(() => null),
        tmdbGetSimilar(mediaType, matched.id).catch(() => null),
      ]);

      const backdrops = Array.isArray(images.backdrops) ? images.backdrops : [];
      const sortedBackdrops = [...backdrops].sort((a, b) => {
        const aNoLang = a.iso_639_1 === null ? 1 : 0;
        const bNoLang = b.iso_639_1 === null ? 1 : 0;
        if (aNoLang !== bNoLang) return bNoLang - aNoLang;
        return (b.vote_average || 0) - (a.vote_average || 0);
      });
      const backdropPath =
        sortedBackdrops[0]?.file_path || matched.backdrop_path || null;

      const logos = Array.isArray(images.logos) ? images.logos : [];
      const zhLogos = logos
        .filter((item) => {
          const lang = (item.iso_639_1 || '').toLowerCase();
          return lang === 'zh' || lang.startsWith('zh-');
        })
        .sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0));
      const logoPath = zhLogos[0]?.file_path || null;

      const movie =
        mediaType === 'movie' ? (detail as TmdbMovieDetail | null) : null;
      const tv = mediaType === 'tv' ? (detail as TmdbTvDetail | null) : null;
      const toPerson = (
        name: string,
        role: string | undefined,
        path: string | null,
      ): DetailPerson => ({
        name,
        role: role || '',
        avatar: path ? toTmdbPosterUrl(path, 'w185') : '',
      });

      const art: DetailArtData = {
        backdrop: backdropPath ? toTmdbPosterUrl(backdropPath, 'w1280') : null,
        logo: logoPath ? toTmdbPosterUrl(logoPath, 'w500') : null,
        type: mediaType,
        title: movie?.title || tv?.name || matched.title || matched.name || '',
        year: pickYear(
          movie?.release_date ||
            tv?.first_air_date ||
            matched.release_date ||
            matched.first_air_date,
        ),
        overview: (detail?.overview || matched.overview || '').trim(),
        poster: toTmdbPosterUrl(
          detail?.poster_path || matched.poster_path || null,
          'w780',
        ),
        genres: (detail?.genres || []).map((g) => g.name).filter(Boolean),
        countries: (detail?.production_countries || [])
          .map((c) => c.name)
          .filter(Boolean),
        rating:
          detail?.vote_average && detail.vote_average > 0
            ? Math.round(detail.vote_average * 10) / 10
            : undefined,
        runtime: movie?.runtime ? `${movie.runtime}分钟` : undefined,
        episodes: tv?.number_of_episodes || undefined,
        directors: (credits?.crew || [])
          .filter((member) => member.job === 'Director')
          .slice(0, 3)
          .map((member) => toPerson(member.name, '导演', member.profile_path)),
        cast: (credits?.cast || [])
          .slice(0, 10)
          .map((member) =>
            toPerson(member.name, member.character, member.profile_path),
          ),
        similar: ((similar?.results || []) as TmdbSearchMediaResult[])
          .slice(0, 12)
          .map((item) => ({
            title: item.title || item.name || '',
            poster: toTmdbPosterUrl(item.poster_path || null, 'w342'),
            year: pickYear(item.release_date || item.first_air_date),
            rate:
              item.vote_average && item.vote_average > 0
                ? item.vote_average.toFixed(1)
                : '',
          }))
          .filter((item) => item.title),
      };
      setDetailArtCache(cacheKey, art);

      return NextResponse.json(art, {
        status: 200,
        headers: responseHeaders,
      });
    } catch {
      // 网络错误不缓存，前端正常降级
      return NextResponse.json({ backdrop: null, logo: null }, { status: 200 });
    }
  }

  if (!(await isTmdbEnabled())) {
    return NextResponse.json({ error: 'TMDB 未启用' }, { status: 400 });
  }

  try {
    if (action === 'search') {
      const type = searchParams.get('type');
      const query = (searchParams.get('query') || '').trim();
      const page = parsePositiveInt(searchParams.get('page')) || 1;

      if (!isSearchType(type)) {
        return NextResponse.json(
          { error: 'type 必须是 movie、tv 或 multi' },
          { status: 400 },
        );
      }

      if (!query) {
        return NextResponse.json({ error: 'query 不能为空' }, { status: 400 });
      }

      return NextResponse.json(await tmdbSearch(type, query, page));
    }

    if (action === 'detail') {
      const type = searchParams.get('type');
      const id = parsePositiveInt(searchParams.get('id'));

      if (!isDetailType(type)) {
        return NextResponse.json(
          { error: 'type 必须是 movie 或 tv' },
          { status: 400 },
        );
      }

      if (!id) {
        return NextResponse.json({ error: 'id 无效' }, { status: 400 });
      }

      return NextResponse.json(
        type === 'movie'
          ? await tmdbGetMovieDetail(id)
          : await tmdbGetTvDetail(id),
      );
    }

    if (action === 'credits') {
      const type = searchParams.get('type');
      const id = parsePositiveInt(searchParams.get('id'));
      if (!isDetailType(type) || !id) {
        return NextResponse.json({ error: 'type 或 id 无效' }, { status: 400 });
      }
      return NextResponse.json(await tmdbGetCredits(type, id));
    }

    if (action === 'images') {
      const type = searchParams.get('type');
      const id = parsePositiveInt(searchParams.get('id'));
      if (!isDetailType(type) || !id) {
        return NextResponse.json({ error: 'type 或 id 无效' }, { status: 400 });
      }
      return NextResponse.json(await tmdbGetImages(type, id));
    }

    if (action === 'similar') {
      const type = searchParams.get('type');
      const id = parsePositiveInt(searchParams.get('id'));
      if (!isDetailType(type) || !id) {
        return NextResponse.json({ error: 'type 或 id 无效' }, { status: 400 });
      }
      return NextResponse.json(await tmdbGetSimilar(type, id));
    }

    if (action === 'episode') {
      const id = parsePositiveInt(searchParams.get('id'));
      const season = parsePositiveInt(searchParams.get('season'));
      const episode = parsePositiveInt(searchParams.get('episode'));

      if (!id || !season || !episode) {
        return NextResponse.json(
          { error: 'id、season 和 episode 必须是正整数' },
          { status: 400 },
        );
      }

      return NextResponse.json(await tmdbGetEpisodeDetail(id, season, episode));
    }

    return NextResponse.json(
      { error: '不支持的 TMDB action' },
      { status: 400 },
    );
  } catch (error) {
    const mapped = mapTmdbError(error);
    return NextResponse.json(
      {
        error: mapped.error,
        ...(mapped.details ? { details: mapped.details } : {}),
      },
      { status: mapped.status },
    );
  }
}

interface SpotlightRequestItem {
  doubanId: string;
  title: string;
  year?: string | number;
  type: DetailType;
}

interface SpotlightData {
  backdrop: string;
  overview: string;
}

interface SpotlightCacheEntry {
  value: SpotlightData | null;
  expiresAt: number;
}

const SPOTLIGHT_MAX_ITEMS = 20;
const SPOTLIGHT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SPOTLIGHT_CACHE_MAX_SIZE = 500;
const spotlightCache = new Map<string, SpotlightCacheEntry>();

function getSpotlightCache(key: string): SpotlightData | null | undefined {
  const entry = spotlightCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    spotlightCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function setSpotlightCache(key: string, value: SpotlightData | null): void {
  if (spotlightCache.has(key)) {
    spotlightCache.delete(key);
  } else if (spotlightCache.size >= SPOTLIGHT_CACHE_MAX_SIZE) {
    const oldestKey = spotlightCache.keys().next().value;
    if (oldestKey !== undefined) {
      spotlightCache.delete(oldestKey);
    }
  }
  spotlightCache.set(key, {
    value,
    expiresAt: Date.now() + SPOTLIGHT_CACHE_TTL_MS,
  });
}

function parseSpotlightBody(body: unknown): SpotlightRequestItem[] | null {
  if (!Array.isArray(body) || body.length > SPOTLIGHT_MAX_ITEMS) {
    return null;
  }

  const parsed: SpotlightRequestItem[] = [];
  for (const raw of body) {
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Record<string, unknown>;
    const doubanId =
      typeof item.doubanId === 'string' || typeof item.doubanId === 'number'
        ? String(item.doubanId).trim()
        : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const type = item.type;

    if (!doubanId || !title || !isDetailType(String(type))) {
      return null;
    }

    const year =
      typeof item.year === 'string' || typeof item.year === 'number'
        ? item.year
        : undefined;

    parsed.push({ doubanId, title, year, type: type as DetailType });
  }

  return parsed;
}

export async function POST(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const action = (searchParams.get('action') || '').trim();

  if (action !== 'spotlight') {
    return NextResponse.json(
      { error: '不支持的 TMDB POST action' },
      { status: 400 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: '请求体必须是有效 JSON' },
      { status: 400 },
    );
  }

  const items = parseSpotlightBody(body);
  if (!items) {
    return NextResponse.json(
      {
        error: `请求体必须为 0–${SPOTLIGHT_MAX_ITEMS} 条合法 Spotlight 项数组`,
      },
      { status: 400 },
    );
  }

  const responseHeaders = {
    'Cache-Control': 'private, max-age=86400',
  };

  if (!(await isTmdbEnabled())) {
    const emptyResult: Record<string, SpotlightData | null> = {};
    for (const item of items) {
      emptyResult[item.doubanId] = null;
    }
    return NextResponse.json(emptyResult, {
      status: 200,
      headers: responseHeaders,
    });
  }

  const output: Record<string, SpotlightData | null> = {};
  const pending: SpotlightRequestItem[] = [];

  for (const item of items) {
    const cached = getSpotlightCache(item.doubanId);
    if (cached !== undefined) {
      output[item.doubanId] = cached;
    } else {
      pending.push(item);
    }
  }

  await Promise.all(
    pending.map(async (item) => {
      try {
        const searchRes = await tmdbSearch(item.type, item.title, 1);
        const matched = matchTmdbSpotlightResult(
          searchRes.results || [],
          item.type,
          item.year,
        );
        const value: SpotlightData | null = matched
          ? {
              backdrop: matched.backdropPath
                ? toTmdbPosterUrl(matched.backdropPath, 'w1280')
                : '',
              overview: matched.overview,
            }
          : null;
        setSpotlightCache(item.doubanId, value);
        output[item.doubanId] = value;
      } catch {
        // Do not cache transient TMDB failures; retry on the next request.
        output[item.doubanId] = null;
      }
    }),
  );

  return NextResponse.json(output, {
    status: 200,
    headers: responseHeaders,
  });
}
