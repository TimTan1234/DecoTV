import { isSamePlayRecordMedia } from './play-record-dedupe';
import type { DoubanItem } from './types';

export interface SpotlightItem extends DoubanItem {
  mediaType: 'movie' | 'tv';
}

type WatchedMedia = { title?: string | null; year?: string | null };

const POOL_SIZE = 20;
const MOVIE_COUNT = 3;
const TV_COUNT = 2;

/** 本地日期字符串，例如 2026-12-10，同一天内保持不变 */
export function getDayKey(date = new Date()): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function hashString(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

// mulberry32：同一种子得到同一串随机数
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickFromPool<T extends DoubanItem>(
  items: T[],
  count: number,
  watched: WatchedMedia[],
  seed: string,
): T[] {
  const pool = items.slice(0, POOL_SIZE);
  const isWatched = (item: T) =>
    watched.some((record) => isSamePlayRecordMedia(item, record));

  const random = createRandom(hashString(seed));
  const shuffled = [...pool];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  // 没看过的排前面；不够时再用看过的补足，保证大图不空
  shuffled.sort((a, b) => Number(isWatched(a)) - Number(isWatched(b)));
  return shuffled.slice(0, count);
}

/**
 * 按天轮换的首页大图：从热门前 20 部里挑 3 部电影、2 部剧集，跳过已看过的，
 * 同一天结果固定，第二天自动换一批。电影与剧集交替排列。
 */
export function pickSpotlightItems(
  movies: DoubanItem[],
  tvShows: DoubanItem[],
  watched: WatchedMedia[] = [],
  dayKey: string = getDayKey(),
): SpotlightItem[] {
  const m = pickFromPool(movies, MOVIE_COUNT, watched, `${dayKey}:movie`).map(
    (item) => ({ ...item, mediaType: 'movie' as const }),
  );
  const t = pickFromPool(tvShows, TV_COUNT, watched, `${dayKey}:tv`).map(
    (item) => ({ ...item, mediaType: 'tv' as const }),
  );

  const result: SpotlightItem[] = [];
  const maxLen = Math.max(m.length, t.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (m[i]) result.push(m[i]);
    if (t[i]) result.push(t[i]);
  }
  return result;
}
