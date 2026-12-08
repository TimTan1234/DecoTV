/**
 * 替代封面（仅服务端）：卡片封面全部加载失败或为空时，按片名和年份找一张。
 * 先问豆瓣，找不到再用正式源的搜索结果；结果（含「没找到」）带 TTL 缓存。
 */
import { fetchImageCached } from '@/lib/image-cache';

export const COVER_HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const COVER_MISS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5000;

export interface CoverCandidate {
  title?: string;
  year?: string;
  poster?: string;
}

export interface CoverLookupDeps {
  /** 豆瓣建议接口的结果，poster 是封面地址。 */
  searchDouban: (title: string) => Promise<CoverCandidate[]>;
  /** 正式源的搜索结果。 */
  searchSources: (title: string) => Promise<CoverCandidate[]>;
}

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 片名（忽略大小写、空白、标点）完全相同，且年份相同；调用方没给年份时只比片名。 */
export function matchesTitleYear(
  candidate: CoverCandidate,
  title: string,
  year?: string,
): boolean {
  const wanted = normalizeTitle(title);
  if (!wanted || normalizeTitle(candidate.title ?? '') !== wanted) return false;
  return !year || (candidate.year ?? '').trim() === year.trim();
}

/** 取片名和年份都匹配、且有封面的第一个结果的封面。 */
export function pickCover(
  candidates: CoverCandidate[],
  title: string,
  year?: string,
): string | null {
  const hit = candidates.find(
    (item) => item.poster && matchesTitleYear(item, title, year),
  );
  return hit?.poster ?? null;
}

export async function findFallbackCover(
  title: string,
  year: string | undefined,
  deps: CoverLookupDeps,
): Promise<string | null> {
  const fromDouban = await deps.searchDouban(title).catch(() => []);
  const doubanCover = pickCover(fromDouban, title, year);
  if (doubanCover) return doubanCover;

  const fromSources = await deps.searchSources(title).catch(() => []);
  const sourceCover = pickCover(fromSources, title, year);
  if (sourceCover) {
    // 预热磁盘缓存，浏览器随后走 /api/image-proxy 时可直接命中。
    fetchImageCached(sourceCover).catch(() => undefined);
  }
  return sourceCover;
}

// ---- 缓存：内存 LRU（Map 的插入顺序）+ 进行中请求去重 ----

const cache = new Map<string, { cover: string | null; expiresAt: number }>();
const inflight = new Map<string, Promise<string | null>>();

export function clearCoverCache(): void {
  cache.clear();
  inflight.clear();
}

export async function getFallbackCover(
  title: string,
  year: string | undefined,
  deps: CoverLookupDeps,
  now = () => Date.now(),
): Promise<string | null> {
  const key = `${normalizeTitle(title)}|${year ?? ''}`;

  const hit = cache.get(key);
  if (hit && hit.expiresAt > now()) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.cover;
  }

  let pending = inflight.get(key);
  if (!pending) {
    pending = findFallbackCover(title, year, deps).then((cover) => {
      cache.delete(key);
      cache.set(key, {
        cover,
        expiresAt: now() + (cover ? COVER_HIT_TTL_MS : COVER_MISS_TTL_MS),
      });
      if (cache.size > MAX_CACHE_ENTRIES) {
        cache.delete(cache.keys().next().value as string);
      }
      return cover;
    });
    inflight.set(key, pending);
    const clear = () => inflight.delete(key);
    pending.then(clear, clear);
  }
  return pending;
}
