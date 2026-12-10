import type { SearchResult } from './types';

const DETAIL_SOURCES_STORAGE_PREFIX = 'deco-detail-sources:';
const DETAIL_SOURCES_TTL_MS = 10 * 60 * 1000;

interface DetailSourcesCachePayload {
  results: SearchResult[];
  savedAt: number;
}

export function buildDetailSourcesCacheKey(title: string): string {
  return `${DETAIL_SOURCES_STORAGE_PREFIX}${title.trim()}`;
}

export function saveDetailSourcesCache(
  title: string,
  results: SearchResult[],
): void {
  if (typeof window === 'undefined') return;
  const trimmed = title.trim();
  if (!trimmed || !Array.isArray(results) || results.length === 0) return;

  try {
    const payload: DetailSourcesCachePayload = {
      results,
      savedAt: Date.now(),
    };
    window.sessionStorage.setItem(
      buildDetailSourcesCacheKey(trimmed),
      JSON.stringify(payload),
    );
  } catch {
    // 忽略 sessionStorage 写入失败（无痕模式或配额不足）
  }
}

export function consumeDetailSourcesCache(
  title: string,
): SearchResult[] | null {
  if (typeof window === 'undefined') return null;
  const trimmed = title.trim();
  if (!trimmed) return null;

  const key = buildDetailSourcesCacheKey(trimmed);
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    window.sessionStorage.removeItem(key);

    const parsed = JSON.parse(raw) as Partial<DetailSourcesCachePayload>;
    if (
      !parsed ||
      !Array.isArray(parsed.results) ||
      typeof parsed.savedAt !== 'number'
    ) {
      return null;
    }

    if (Date.now() - parsed.savedAt > DETAIL_SOURCES_TTL_MS) {
      return null;
    }

    return parsed.results;
  } catch {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // ignore
    }
    return null;
  }
}
