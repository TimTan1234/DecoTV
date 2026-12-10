import { isSamePlayRecordMedia } from './play-record-dedupe';

type FavoriteLike = { title?: string | null; year?: string | null };

/**
 * 收藏按「作品」而不是「播放源」判断：同一个 source+id，或片名相同且年份不冲突，
 * 都算同一部。首页大图用豆瓣 ID 收藏、播放页用播放源收藏，靠这个互相认出对方。
 */
export function findMatchingFavoriteKeys(
  favorites: Record<string, FavoriteLike> | null | undefined,
  target: { source?: string; id?: string; title?: string; year?: string },
): string[] {
  if (!favorites) return [];
  const exactKey =
    target.source && target.id ? `${target.source}+${target.id}` : '';
  return Object.entries(favorites)
    .filter(
      ([key, favorite]) =>
        key === exactKey ||
        (Boolean(target.title) && isSamePlayRecordMedia(favorite, target)),
    )
    .map(([key]) => key);
}

/** 把 "source+id" 拆回 [source, id]；id 里可能还有 '+'，只按第一个拆 */
export function splitFavoriteKey(key: string): [string, string] {
  const index = key.indexOf('+');
  return index === -1 ? [key, ''] : [key.slice(0, index), key.slice(index + 1)];
}
