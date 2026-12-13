export const CMS_MEDIA_PATTERN = /\.(m3u8|mp4|flv|m4v|mkv|webm|mov)(?:[?#]|$)/i;

export function buildCmsUrl(base: string, query: string): string {
  const hashOffset = base.indexOf('#');
  const address = hashOffset < 0 ? base : base.slice(0, hashOffset);
  return `${address}${address.includes('?') ? '&' : '?'}${query}`;
}

export function parseVodPlayUrl(value?: string): {
  episodes: string[];
  titles: string[];
} {
  let episodes: string[] = [];
  let titles: string[] = [];
  let mediaCount = 0;
  if (typeof value !== 'string' || !value) return { episodes, titles };

  for (const group of value.split('$$$')) {
    const matchEpisodes: string[] = [];
    const matchTitles: string[] = [];
    for (const entry of group.split('#')) {
      const separator = entry.indexOf('$');
      if (separator === -1) continue;
      const url = entry.slice(separator + 1).trim();
      if (!/^https?:\/\//i.test(url)) continue;
      matchEpisodes.push(url);
      matchTitles.push(entry.slice(0, separator).trim());
    }
    const count = matchEpisodes.filter((url) =>
      CMS_MEDIA_PATTERN.test(url),
    ).length;
    if (
      count > mediaCount ||
      (count === mediaCount && matchEpisodes.length > episodes.length)
    ) {
      episodes = matchEpisodes;
      titles = matchTitles;
      mediaCount = count;
    }
  }
  return { episodes, titles };
}
