import { matchesPlayTarget } from './match-target';
import {
  comparePlaybackMetrics,
  getResolutionSpeedTier,
  hasMeasuredMediaThroughput,
  isVerifiedPlaybackResult,
} from './source-ranking';
import type { SearchResult } from '../types';
import { formatVideoLoadSpeed, type VideoSourceTestResult } from '../utils';

export { matchesPlayTarget, matchesRequestedYear } from './match-target';

/** 过滤出匹配的新源，并按 source+id 去重（对已有源和结果自身） */
export function pickNewMoreSources(
  results: SearchResult[],
  existing: Array<Pick<SearchResult, 'source' | 'id'>>,
  target: { title: string; year: string; searchType?: string },
): SearchResult[] {
  const seen = new Set(existing.map((item) => `${item.source}-${item.id}`));
  return results.filter((result) => {
    const key = `${result.source}-${result.id}`;
    if (seen.has(key) || !matchesPlayTarget(result, target)) return false;
    seen.add(key);
    return true;
  });
}

/** 是否已有 1080p 且速度够用的源 */
export function hasPreferredResolutionSource(
  sources: Array<Pick<SearchResult, 'source' | 'id'>>,
  results: Map<string, VideoSourceTestResult>,
): boolean {
  return sources.some(
    (source) =>
      getResolutionSpeedTier(results.get(`${source.source}-${source.id}`)) ===
      1,
  );
}

/** 已实测的源里排名最靠前的 limit 个 */
export function pickTopSources(
  sources: SearchResult[],
  results: Map<string, VideoSourceTestResult>,
  limit: number,
): SearchResult[] {
  const keyOf = (source: SearchResult) => `${source.source}-${source.id}`;
  return sources
    .filter((source) => isVerifiedPlaybackResult(results.get(keyOf(source))))
    .sort((a, b) =>
      comparePlaybackMetrics(
        results.get(keyOf(a)),
        results.get(keyOf(b)),
        a,
        b,
      ),
    )
    .slice(0, limit);
}

/** 已实测的源里排名最靠前的一个 */
export function pickTopSource(
  sources: SearchResult[],
  results: Map<string, VideoSourceTestResult>,
): SearchResult | undefined {
  return pickTopSources(sources, results, 1)[0];
}

/**
 * 是否提醒「有更好的源」：排名第一的源档位严格优于当前源；
 * 当前源没有实测结果时，只有第一名属于第 1 档（1080p 且够快）才提醒。
 */
export function shouldRemindBetterSource(options: {
  current: VideoSourceTestResult | undefined;
  top: VideoSourceTestResult | undefined;
  alreadyHandled: boolean;
}): boolean {
  const { current, top, alreadyHandled } = options;
  if (alreadyHandled || !top) return false;
  const topTier = getResolutionSpeedTier(top);
  if (topTier === 4) return false;
  if (!hasMeasuredMediaThroughput(current)) return topTier === 1;
  return topTier < getResolutionSpeedTier(current);
}

export function buildBetterSourceHintText(
  source: Pick<SearchResult, 'source_name'>,
  result: VideoSourceTestResult,
): string {
  return `发现更好的源：${source.source_name} ${result.quality.toUpperCase()} · ${formatVideoLoadSpeed(result.speedKBps)}`;
}
