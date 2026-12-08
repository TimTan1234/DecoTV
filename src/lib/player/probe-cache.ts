import { getManifestHost, type KeyValueStorage } from './direct-manifest';
import { pickTopSource } from './more-sources';
import {
  getResolutionSpeedTier,
  hasMeasuredMediaThroughput,
} from './source-ranking';
import type { SearchResult } from '../types';
import { formatVideoLoadSpeed, type VideoSourceTestResult } from '../utils';

/**
 * 测速结果缓存（localStorage）：按「源 key + CDN 主机名」保存分辨率、速度、延迟和测量时间。
 * 下次进入播放页时，新鲜的缓存结果可以让首播优选直接起播，不用等测速。
 */
const PROBE_CACHE_KEY = 'deco_probe_cache';
export const PROBE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const PROBE_CACHE_MAX_ENTRIES = 200;

interface ProbeCacheEntry {
  quality: string;
  speedKBps: number;
  pingTime: number;
  testedAt: number;
}

function getStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function cacheKey(sourceKey: string, host: string) {
  return `${sourceKey}|${host.toLowerCase()}`;
}

function readCache(
  storage: KeyValueStorage | null,
): Record<string, ProbeCacheEntry> {
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(PROBE_CACHE_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

/** 只缓存实测到媒体吞吐量的结果；已过期的和超出上限的（最旧的先淘汰）一并清掉 */
export function saveProbeResult(
  sourceKey: string,
  host: string,
  result: VideoSourceTestResult,
  now = Date.now(),
  storage: KeyValueStorage | null = getStorage(),
): void {
  if (!storage || !sourceKey || !host || result.fromCache) return;
  if (!hasMeasuredMediaThroughput(result)) return;

  const entries = Object.entries(readCache(storage)).filter(
    ([key, entry]) =>
      key !== cacheKey(sourceKey, host) &&
      typeof entry?.testedAt === 'number' &&
      now - entry.testedAt < PROBE_CACHE_TTL_MS,
  );
  entries.push([
    cacheKey(sourceKey, host),
    {
      quality: result.quality,
      speedKBps: result.speedKBps as number,
      pingTime: result.pingTime,
      testedAt: now,
    },
  ]);
  entries.sort((a, b) => b[1].testedAt - a[1].testedAt);
  try {
    storage.setItem(
      PROBE_CACHE_KEY,
      JSON.stringify(
        Object.fromEntries(entries.slice(0, PROBE_CACHE_MAX_ENTRIES)),
      ),
    );
  } catch {
    // 存储已满或不可用时忽略
  }
}

/** 取新鲜（6 小时内）的缓存结果，标记 fromCache 供界面显示「缓存」 */
export function loadProbeResult(
  sourceKey: string,
  host: string,
  now = Date.now(),
  storage: KeyValueStorage | null = getStorage(),
): VideoSourceTestResult | undefined {
  const entry = readCache(storage)[cacheKey(sourceKey, host)];
  if (
    !entry ||
    typeof entry.testedAt !== 'number' ||
    entry.testedAt > now ||
    now - entry.testedAt >= PROBE_CACHE_TTL_MS
  ) {
    return undefined;
  }
  return {
    quality: entry.quality,
    loadSpeed: formatVideoLoadSpeed(entry.speedKBps),
    pingTime: entry.pingTime,
    speedKBps: entry.speedKBps,
    testedAt: entry.testedAt,
    status: 'ok',
    playable: true,
    hasError: false,
    fromCache: true,
  };
}

/** 保存一个源当前这集的实测结果（地址取这一集的播放地址） */
export function saveSourceProbeResult(
  source: Pick<SearchResult, 'source'>,
  episodeUrl: string,
  result: VideoSourceTestResult,
): void {
  saveProbeResult(source.source, getManifestHost(episodeUrl), result);
}

/** 当前这集每个源的新鲜缓存结果（key 同 `${source}-${id}`） */
export function loadCachedSourceResults(
  sources: SearchResult[],
  episodeIndex: number,
  now = Date.now(),
  storage: KeyValueStorage | null = getStorage(),
): Map<string, VideoSourceTestResult> {
  const results = new Map<string, VideoSourceTestResult>();
  for (const source of sources) {
    const episodeUrl = source.episodes?.[episodeIndex] || source.episodes?.[0];
    if (!episodeUrl) continue;
    const cached = loadProbeResult(
      source.source,
      getManifestHost(episodeUrl),
      now,
      storage,
    );
    if (cached) results.set(`${source.source}-${source.id}`, cached);
  }
  return results;
}

/**
 * 首播优选的快速路径：缓存里有新鲜结果、且属于第 1 档（1080p 够快）或第 2 档（720p 够快）
 * 的源中最好的一个。没有就返回 undefined，走正常的测速等待。
 */
export function pickCachedInitialSource(
  sources: SearchResult[],
  episodeIndex: number,
  now = Date.now(),
  storage: KeyValueStorage | null = getStorage(),
): SearchResult | undefined {
  const cached = loadCachedSourceResults(sources, episodeIndex, now, storage);
  for (const [key, result] of cached) {
    const tier = getResolutionSpeedTier(result);
    if (tier !== 1 && tier !== 2) cached.delete(key);
  }
  return pickTopSource(sources, cached);
}
