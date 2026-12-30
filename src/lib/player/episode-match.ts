type Listing = { episodes: string[]; episodes_titles?: string[] };
const extra =
  /预告|预览|花絮|彩蛋|片花|特辑|先导|幕后|番外|trailer|preview|behind the scenes/i;

function numberOf(text: string) {
  if (/^\d+$/.test(text)) return Number(text);
  let value = 0;
  let digit = 0;
  for (const c of text) {
    if (c === '十' || c === '百') {
      value += (digit || 1) * (c === '十' ? 10 : 100);
      digit = 0;
    } else digit = '零一二三四五六七八九'.indexOf(c);
  }
  return value + digit;
}

function episodeNumber(label: string): number | undefined {
  const match = label.match(
    /^(?:s\d+)?(?:ep?|第)?(\d{1,5}|[零一二三四五六七八九十百]+)(?:集|话|期|回|$|[-:：])/i,
  );
  return match ? numberOf(match[1]) : undefined;
}

function normalize(label?: string) {
  return (label || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

/**
 * Same-site retries must never infer an episode from its array position.
 * Lines can be reversed, have gaps or contain trailers. Treat a season,
 * a split episode and a special as distinct unless the label is identical.
 */
export function lineEpisodeKey(label: string, single: boolean): string {
  const name = normalize(label);
  if (!name || extra.test(name)) return '';
  if (
    single &&
    /^(?:正片|电影|完整版|蓝光|高清|超清|hd|bd|1080p|720p|4k)$/.test(name)
  )
    return 'movie';
  const n = episodeNumber(name);
  if (n === undefined || /[上下中]|part\d|第.+季|\d[-~至]\d/.test(name))
    return 'label:' + name;
  const season = name.match(/^s(\d+)e/)?.[1];
  return 'episode:' + (season ? Number(season) : '') + ':' + n;
}

/** 有明确编号时只匹配同一集，缺少编号时按正片顺序回退。 */
export function matchEpisode(
  target: Listing,
  index: number,
  from?: Listing | null,
  savedTitle?: string,
): number {
  if (!target?.episodes?.length || index < 0) return -1;
  const label = normalize(savedTitle || from?.episodes_titles?.[index]);
  const titles = target.episodes_titles || [];
  const available = target.episodes
    .map((_, i) => i)
    .filter((i) => !extra.test(titles[i] || ''));
  const valid = (i: number) => (target.episodes[i]?.trim() ? i : -1);
  if (target === from && !savedTitle) return valid(index);
  if (label) {
    const exact = titles.flatMap((name, i) =>
      normalize(name) === label ? [i] : [],
    );
    if (exact.length === 1) return valid(exact[0]);
    if (extra.test(label)) return -1;
  }
  const ordinal =
    index -
    (from?.episodes_titles?.slice(0, index).filter((name) => extra.test(name))
      .length || 0);
  const expected = episodeNumber(label) ?? ordinal + 1;
  const season = label.match(/^s(\d+)e/)?.[1];
  const numbered = available.filter(
    (i) => episodeNumber(normalize(titles[i])) !== undefined,
  );
  if (numbered.length) {
    const matches = numbered.filter((i) => {
      const name = normalize(titles[i]);
      const otherSeason = name.match(/^s(\d+)e/)?.[1];
      return (
        (!season || !otherSeason || Number(otherSeason) === Number(season)) &&
        episodeNumber(name) === expected
      );
    });
    return matches.length === 1 ? valid(matches[0]) : -1;
  }
  return valid(
    available[(episodeNumber(label) ?? 0) > 0 ? expected - 1 : ordinal] ?? -1,
  );
}

export function compatibleDuration(
  previous: number | undefined,
  next: number | undefined,
  position = 0,
) {
  if (!next || !Number.isFinite(next)) return true;
  if (position > next + 2) return false;
  if (!previous || !Number.isFinite(previous)) return true;
  return Math.abs(previous - next) <= Math.max(90, previous * 0.2);
}

/**
 * 换源后的续播位置。两个版本时长不同多半是片头或片尾长度不同，
 * 无法确定差在哪一端：新版本更短时回退差值，更长时保持原位置，
 * 保证不漏看，最多重看「时长差」这么多。
 */
export function mapResumePosition(
  position: number,
  fromDuration: number | undefined,
  toDuration: number | undefined,
): number {
  if (!(position > 0) || !fromDuration || !toDuration) return position;
  const diff = toDuration - fromDuration;
  if (diff >= -3) return position;
  return Math.max(0, position + diff);
}
