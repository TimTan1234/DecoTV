import { normalizePlayTitle } from './normalize-play-title';
import type { SearchResult } from '../types';

function normalizeYearForMatch(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized === 'unknown' ||
    normalized === '0' ||
    normalized === 'null' ||
    normalized === 'undefined'
  ) {
    return '';
  }

  const matchedYear = normalized.match(/\d{4}/)?.[0];
  return matchedYear || '';
}

export function matchesRequestedYear(
  resultYear: string,
  requestedYear: string,
): boolean {
  const normalizedRequestedYear = normalizeYearForMatch(requestedYear);
  if (!normalizedRequestedYear) {
    return true;
  }

  return normalizeYearForMatch(resultYear) === normalizedRequestedYear;
}

/** 搜索结果是否是播放页当前这部剧（片名、年份、类型都匹配） */
export function matchesPlayTarget(
  result: SearchResult,
  target: { title: string; year: string; searchType?: string },
): boolean {
  const title = normalizePlayTitle(target.title);
  if (!title || normalizePlayTitle(result.title) !== title) return false;

  const typeMatches =
    (target.searchType === 'tv' && result.episodes.length > 1) ||
    (target.searchType === 'movie' && result.episodes.length === 1);
  if (target.searchType && !typeMatches) return false;
  if (matchesRequestedYear(result.year || '', target.year)) return true;

  // Bridge may omit the release year. Only accept its explicit placeholder
  // when the requested media type can be checked against the episode count.
  return (
    typeMatches &&
    result.source?.startsWith('bridge_') === true &&
    result.year?.trim().toLowerCase() === 'unknown'
  );
}
