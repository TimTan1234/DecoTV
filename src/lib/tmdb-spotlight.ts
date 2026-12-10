import type { TmdbMediaType, TmdbSearchMediaResult } from './tmdb.types';

export interface TmdbSpotlightMatch {
  backdropPath: string | null;
  overview: string;
}

export function extractYear(value?: string | number | null): number | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const match = text.match(/\b((?:19|20)\d{2})\b/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 纯匹配函数：在 TMDB 搜索结果中寻找第一个类型一致且上映/首播年份与目标年份相差 <= 1 年的原始条目。
 * 宁缺勿错：无法解析年份、类型不符或年份差 > 1 均拒绝。
 */
export function findMatchingTmdbResult(
  results: TmdbSearchMediaResult[],
  expectedType: TmdbMediaType,
  targetYear?: string | number | null,
): TmdbSearchMediaResult | null {
  const expectedYear = extractYear(targetYear);
  if (expectedYear === null || !Array.isArray(results)) {
    return null;
  }

  for (const item of results) {
    if (!item || typeof item !== 'object') continue;

    // 若结果带 media_type，必须与期望类型完全一致
    if (item.media_type && item.media_type !== expectedType) {
      continue;
    }

    // 按类型取对应日期字段，避免电影与剧集错配
    const candidateDate =
      expectedType === 'movie' ? item.release_date : item.first_air_date;
    const candidateYear = extractYear(candidateDate);
    if (candidateYear === null) {
      continue;
    }

    if (Math.abs(candidateYear - expectedYear) <= 1) {
      return item;
    }
  }

  return null;
}

export function matchTmdbSpotlightResult(
  results: TmdbSearchMediaResult[],
  expectedType: TmdbMediaType,
  targetYear?: string | number | null,
): TmdbSpotlightMatch | null {
  const item = findMatchingTmdbResult(results, expectedType, targetYear);
  if (!item) return null;

  const backdropPath =
    typeof item.backdrop_path === 'string' && item.backdrop_path.trim()
      ? item.backdrop_path.trim()
      : null;
  const overview =
    typeof item.overview === 'string' ? item.overview.trim() : '';

  if (!backdropPath && !overview) {
    return null;
  }

  return { backdropPath, overview };
}
