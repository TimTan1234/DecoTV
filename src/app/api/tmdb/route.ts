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

interface DetailArtData {
  backdrop: string | null;
  logo: string | null;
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
    const type = searchParams.get('type');

    if (!title || !isDetailType(type)) {
      return NextResponse.json(
        { error: 'title 不能为空且 type 必须是 movie 或 tv' },
        { status: 400 },
      );
    }

    const responseHeaders = {
      'Cache-Control': 'private, max-age=86400',
    };

    if (!(await isTmdbEnabled())) {
      return NextResponse.json({}, { status: 200, headers: responseHeaders });
    }

    const cacheKey = `${type}|${title.toLowerCase()}|${year}`;
    const cached = getDetailArtCache(cacheKey);
    if (cached !== undefined) {
      return NextResponse.json(cached, {
        status: 200,
        headers: responseHeaders,
      });
    }

    try {
      const searchResult = await tmdbSearch(type, title, 1);
      const matched = findMatchingTmdbResult(
        searchResult.results || [],
        type,
        year,
      );

      if (!matched) {
        const emptyArt: DetailArtData = { backdrop: null, logo: null };
        setDetailArtCache(cacheKey, emptyArt);
        return NextResponse.json(emptyArt, {
          status: 200,
          headers: responseHeaders,
        });
      }

      const images = await tmdbGetImages(type, matched.id, {
        includeImageLanguage: 'zh,null',
      });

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

      const art: DetailArtData = {
        backdrop: backdropPath ? toTmdbPosterUrl(backdropPath, 'w1280') : null,
        logo: logoPath ? toTmdbPosterUrl(logoPath, 'w500') : null,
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
