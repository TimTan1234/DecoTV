import type { DoubanCelebrity, DoubanMovieDetail } from '@/hooks/useDoubanInfo';

interface DetailArtPerson {
  name: string;
  role?: string;
  avatar?: string;
}

export interface DetailArtResponse {
  backdrop?: string | null;
  logo?: string | null;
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
  directors?: DetailArtPerson[];
  cast?: DetailArtPerson[];
  similar?: Array<{
    title: string;
    poster: string;
    year: string;
    rate: string;
  }>;
}

function toCelebrities(
  people: DetailArtPerson[] | undefined,
  prefix: string,
): DoubanCelebrity[] | undefined {
  if (!people?.length) return undefined;
  return people.map((person, idx) => ({
    id: `${prefix}-${idx}-${person.name}`,
    name: person.name,
    avatars: person.avatar
      ? { small: person.avatar, medium: person.avatar, large: person.avatar }
      : undefined,
    roles: person.role ? [person.role] : undefined,
  }));
}

/**
 * 豆瓣数据优先；豆瓣缺失（被反爬或无条目）时用 TMDB 补齐空字段。
 */
export function mergeDetailWithTmdb(
  doubanId: string,
  douban: DoubanMovieDetail | null,
  tmdb: DetailArtResponse | null,
): DoubanMovieDetail | null {
  const base = douban?.title ? douban : null;
  if (!tmdb?.title) return base;
  const merged: DoubanMovieDetail = base
    ? { ...base }
    : { id: doubanId, title: tmdb.title };
  if (!merged.year && tmdb.year) merged.year = tmdb.year;
  if (!merged.subtype && tmdb.type) merged.subtype = tmdb.type;
  if (!merged.summary?.trim() && tmdb.overview) merged.summary = tmdb.overview;
  if (!merged.genres?.length && tmdb.genres?.length) {
    merged.genres = tmdb.genres;
  }
  if (!merged.countries?.length && tmdb.countries?.length) {
    merged.countries = tmdb.countries;
  }
  if (!merged.durations?.length && tmdb.runtime) {
    merged.durations = [tmdb.runtime];
  }
  if (!merged.episodes_count && tmdb.episodes) {
    merged.episodes_count = tmdb.episodes;
  }
  if (!(merged.rating?.average && merged.rating.average > 0) && tmdb.rating) {
    merged.rating = { max: 10, average: tmdb.rating, stars: '', min: 0 };
  }
  if (!merged.images?.large && !merged.images?.medium && tmdb.poster) {
    merged.images = {
      small: tmdb.poster,
      medium: tmdb.poster,
      large: tmdb.poster,
    };
  }
  if (!merged.directors?.length) {
    merged.directors = toCelebrities(tmdb.directors, 'tmdb-d');
  }
  if (!merged.casts?.length) {
    merged.casts = toCelebrities(tmdb.cast, 'tmdb-c');
  }
  return merged;
}
