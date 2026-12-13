import type {
  AdminConfig,
  PeakHoursConfig,
  SourceHeartbeatConfig,
  SourceHeartbeatSummary,
  SourcePoolConfig,
} from './admin.types';
import { playbackRuntime } from './playback-runtime';
import { isLocalHttpFailure } from './public-http-queue';
import { subscriptionIdentity } from './source-pool-model';
import { recentEvidence, SOURCE_POOL_POLICY } from './source-pool-policy';
import { enqueueSourceTask } from './source-task-queue';
import { tvboxAdmissionCurrent } from './tvbox/playback-evidence';
import { guardedFetch } from './url-guard';

export type VideoSourceEntry = AdminConfig['SourceConfig'][number];

export interface SourceHeartbeatProbeResult {
  key: string;
  name: string;
  playbackStatus?: 'passed' | 'failed' | 'unverified';
  valid: boolean;
  skipped?: boolean;
  status: 'valid' | 'invalid' | 'skipped';
  message: string;
  latencyMs?: number;
  speedMbps?: number;
  height?: number;
  samples?: number[];
}

export interface SourceHeartbeatRunResult {
  config: AdminConfig;
  summary: SourceHeartbeatSummary;
  results: SourceHeartbeatProbeResult[];
  activeValidCount: number;
  lowSourceWarning: boolean;
}

export type SourceProbeFn = (
  source: VideoSourceEntry,
  timeoutMs: number,
) => Promise<SourceHeartbeatProbeResult>;

const DEFAULT_HEARTBEAT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

export const HEARTBEAT_CONCURRENCY = 6;

export const MAX_SEARCH_SOURCES = Math.max(
  1,
  Number(process.env.MAX_SEARCH_SOURCES) || 10,
);

/**
 * 连续失败多少次才自动禁用。采集站经常短暂抽风，失败一次就禁用会误杀。
 * 成功一次即清零并恢复。
 */
export const DISABLE_AFTER_FAILURES = 2;

// 测速样本：太小会被建连和 TCP 慢启动主导，测出的速度系统性偏低
const CDN_SAMPLE_TARGET_BYTES = 1024 * 1024;
const CDN_SAMPLE_MAX_BYTES = 2 * 1024 * 1024;

export interface QualityRankableSource {
  key: string;
  disabled?: boolean;
  lastHeartbeatStatus?: 'valid' | 'invalid';
  lastHeartbeatLatencyMs?: number;
  lastHeartbeatSpeedMbps?: number;
  lastHeartbeatHeight?: number;
  observedHeight?: number;
  qualitySamples?: number[];
  preferredMinHeight?: number;
  cooling?: boolean;
  playbackHistory?: VideoSourceEntry['playbackHistory'];
  lastPeakSpeedMbps?: number;
  lastPeakAt?: string;
}

/** 高峰速度在这么久以内才参与排序和换优 */
export const PEAK_SPEED_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

function finiteSpeed(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * 排序和换优用的速度：高峰测速在 3 天以内时取高峰速度和最近一次速度中较小的，
 * 否则用最近一次速度。这样晚高峰才慢的源不会因为白天测得快而排在前面。
 */
export function getEffectiveSpeedMbps(
  source: QualityRankableSource,
  nowMs = Date.now(),
): number | undefined {
  const last = finiteSpeed(source.lastHeartbeatSpeedMbps);
  const peak = finiteSpeed(source.lastPeakSpeedMbps);
  const peakAtMs = Date.parse(source.lastPeakAt || '');
  if (
    peak === undefined ||
    !Number.isFinite(peakAtMs) ||
    nowMs - peakAtMs > PEAK_SPEED_MAX_AGE_MS
  ) {
    return last;
  }
  return last === undefined ? peak : Math.min(last, peak);
}

// 只采信明确的清晰度标签，不把年份或集号当成分辨率。
export function sampleCatalogHeights(
  list: Array<{ vod_remarks?: string; vod_name?: string }>,
) {
  return list.slice(0, 10).flatMap((item) => {
    const text = [item?.vod_remarks, item?.vod_name].join(' ');
    const match = text.match(
      /(?:^|[^0-9])(360|480|720|1080|1440|2160)p(?![a-z0-9])/i,
    );
    if (match) return [Number(match[1])];
    if (/(?:^|[^0-9])4k/i.test(text)) return [2160];
    return [];
  });
}

export function recordQualitySamples(
  source: VideoSourceEntry,
  result: SourceHeartbeatProbeResult,
) {
  if (!result.valid) return;
  if (result.height) source.lastHeartbeatHeight = result.height;
  const samples = [
    ...(result.samples || []),
    ...(result.height ? [result.height] : []),
  ];
  if (samples.length)
    source.qualitySamples = [
      ...(source.qualitySamples || []),
      ...samples,
    ].slice(-30);
}

export function sourceQualityTier(source: QualityRankableSource) {
  const minimum = source.preferredMinHeight || 720;
  const samples = source.qualitySamples || [];
  const height = Math.max(
    source.lastHeartbeatHeight || 0,
    source.observedHeight || 0,
    ...samples.slice(-30),
  );
  if (height >= minimum) return 0;
  if (height >= 720) return 1;
  return height ? 2 : 1;
}
function ratio(source: QualityRankableSource) {
  const samples = source.qualitySamples || [];
  if (!samples.length) return 0.5;
  return (
    (samples.filter((n) => n >= (source.preferredMinHeight || 720)).length +
      1) /
    (samples.length + 2)
  );
}

export function rankSourcesByQuality<T extends QualityRankableSource>(
  sources: T[],
  nowMs = Date.now(),
): T[] {
  const statusRank = (status?: 'valid' | 'invalid'): number => {
    if (status === 'valid') return 0;
    if (status === 'invalid') return 2;
    return 1;
  };

  const fallbackRank = (source: QualityRankableSource) =>
    source.lastHeartbeatStatus === 'invalid'
      ? 3
      : source.cooling
        ? 2
        : sourceQualityTier(source) === 2
          ? 1
          : 0;
  return sources
    .map((source, index) => ({ source, index }))
    .sort((a, b) => {
      const fallbackDiff = fallbackRank(a.source) - fallbackRank(b.source);
      if (fallbackDiff) return fallbackDiff;
      const tierDiff =
        sourceQualityTier(a.source) - sourceQualityTier(b.source);
      const statusDiff =
        statusRank(a.source.lastHeartbeatStatus) -
        statusRank(b.source.lastHeartbeatStatus);
      if (statusDiff !== 0) return statusDiff;
      if (tierDiff) return tierDiff;
      const ratioDiff = ratio(b.source) - ratio(a.source);
      if (ratioDiff) return ratioDiff;

      const aSpeed = getEffectiveSpeedMbps(a.source, nowMs) ?? -1;
      const bSpeed = getEffectiveSpeedMbps(b.source, nowMs) ?? -1;
      if (aSpeed !== bSpeed) return bSpeed - aSpeed;

      const reliability = (s: QualityRankableSource) => {
        const samples = s.playbackHistory || [];
        const speeds = samples.flatMap((x) =>
          x.passed && x.speedMbps !== undefined ? [x.speedMbps] : [],
        );
        const avg =
          speeds.reduce((sum, x) => sum + x, 0) / (speeds.length || 1);
        return {
          rate: samples.filter((x) => x.passed).length / (samples.length || 1),
          variance:
            speeds.reduce((sum, x) => sum + (x - avg) ** 2, 0) /
            (speeds.length || 1),
        };
      };
      const ar = reliability(a.source),
        br = reliability(b.source);
      if (ar.rate !== br.rate) return br.rate - ar.rate;
      if (ar.variance !== br.variance) return ar.variance - br.variance;
      const aLatency =
        typeof a.source.lastHeartbeatLatencyMs === 'number' &&
        Number.isFinite(a.source.lastHeartbeatLatencyMs)
          ? a.source.lastHeartbeatLatencyMs
          : Number.POSITIVE_INFINITY;
      const bLatency =
        typeof b.source.lastHeartbeatLatencyMs === 'number' &&
        Number.isFinite(b.source.lastHeartbeatLatencyMs)
          ? b.source.lastHeartbeatLatencyMs
          : Number.POSITIVE_INFINITY;
      if (aLatency !== bLatency) return aLatency - bLatency;

      return a.index - b.index;
    })
    .map((item) => item.source);
}

/**
 * 选出当前最高质量的最多 limit（默认 10）个启用源用于搜索。
 */
export function selectTopQualitySources<T extends QualityRankableSource>(
  sources: T[],
  limit = MAX_SEARCH_SOURCES,
): T[] {
  const safeLimit = Math.max(1, Math.floor(limit));
  return rankSourcesByQuality(sources.filter((s) => !s.disabled)).slice(
    0,
    safeLimit,
  );
}

/**
 * 常用苹果 CMS V10 预设影视源（来自 MoonTV / LunaTV 视频源汇总表）
 */
export const DEFAULT_PRESET_VIDEO_SOURCES: VideoSourceEntry[] = [
  {
    key: 'iqiyizyapi.com',
    name: '🎬-爱奇艺-',
    api: 'https://iqiyizyapi.com/api.php/provide/vod',
    detail: 'https://iqiyizyapi.com',
    from: 'custom',
    disabled: false,
    is_adult: false,
  },
  {
    key: 'dbzy.tv',
    name: '🎬豆瓣资源',
    api: 'https://caiji.dbzy5.com/api.php/provide/vod',
    detail: 'https://caiji.dbzy.tv',
    from: 'custom',
    disabled: false,
    is_adult: false,
  },
  {
    key: 'ffzyapi.com',
    name: '🎬非凡资源',
    api: 'https://api.ffzyapi.com/api.php/provide/vod',
    detail: 'https://api.ffzyapi.com',
    from: 'custom',
    disabled: false,
    is_adult: false,
  },
  {
    key: '360zy.com',
    name: '🎬360资源',
    api: 'https://360zy.com/api.php/provide/vod',
    detail: 'https://360zy.com',
    from: 'custom',
    disabled: false,
    is_adult: false,
  },
  {
    key: 'ikunzy.com',
    name: '🎬iKun资源',
    api: 'https://ikunzyapi.com/api.php/provide/vod',
    detail: 'https://ikunzy.com',
    from: 'custom',
    disabled: false,
    is_adult: false,
  },
  {
    key: 'jszyapi.com',
    name: '🎬极速资源',
    api: 'https://jszyapi.com/api.php/provide/vod',
    detail: 'https://jszyapi.com',
    from: 'custom',
    disabled: false,
    is_adult: false,
  },
  {
    key: 'moduzy.net',
    name: '🎬魔都资源',
    api: 'https://www.mdzyapi.com/api.php/provide/vod',
    detail: 'https://www.moduzy.net',
    from: 'custom',
    disabled: false,
    is_adult: false,
  },
  {
    key: 'wwzy.tv',
    name: '🎬旺旺资源',
    api: 'https://api.wwzy.tv/api.php/provide/vod',
    detail: 'https://api.wwzy.tv',
    from: 'custom',
    disabled: false,
    is_adult: false,
  },
];

export function cloneDefaultPresetVideoSources(): VideoSourceEntry[] {
  return DEFAULT_PRESET_VIDEO_SOURCES.map((source) => ({ ...source }));
}

export function getDefaultSourceHeartbeatConfig(): SourceHeartbeatConfig {
  return {
    enabled: true,
    intervalMinutes: 60,
    minValidSources: 3,
    timeoutMs: 8000,
    peakHours: getDefaultPeakHoursConfig(),
  };
}

export function getDefaultPeakHoursConfig(): PeakHoursConfig {
  return {
    enabled: true,
    timezone: 'Asia/Kuala_Lumpur',
    startHour: 20,
    endHour: 23,
  };
}

function isValidTimezone(timezone: unknown): timezone is string {
  if (typeof timezone !== 'string' || !timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function normalizePeakHoursConfig(
  raw?: Partial<PeakHoursConfig> | null,
): PeakHoursConfig {
  const defaults = getDefaultPeakHoursConfig();
  if (!raw || typeof raw !== 'object') return defaults;

  const isHour = (value: unknown): value is number =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 23;
  const startHour = Number(raw.startHour);
  const endHour = Number(raw.endHour);
  // 起止相同没有意义（空窗口还是全天不明确），按无效处理
  const validHours =
    isHour(startHour) && isHour(endHour) && startHour !== endHour;

  const normalized: PeakHoursConfig = {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    timezone: isValidTimezone(raw.timezone)
      ? raw.timezone.trim()
      : defaults.timezone,
    startHour: validHours ? startHour : defaults.startHour,
    endHour: validHours ? endHour : defaults.endHour,
  };
  if (typeof raw.lastRunAt === 'string' && raw.lastRunAt) {
    normalized.lastRunAt = raw.lastRunAt;
  }
  return normalized;
}

function getZonedParts(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
  }).formatToParts(date);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
  };
}

/** 当前时间（按配置时区）是否在高峰时段内；起始大于结束表示跨午夜，如 22 点到次日 2 点 */
export function isWithinPeakHours(
  peak: PeakHoursConfig,
  now: Date = new Date(),
): boolean {
  const { hour } = getZonedParts(now, peak.timezone);
  return peak.startHour < peak.endHour
    ? hour >= peak.startHour && hour < peak.endHour
    : hour >= peak.startHour || hour < peak.endHour;
}

/**
 * 高峰「场次」的日期（YYYY-MM-DD）：跨午夜时，午夜之后的时段仍算前一天开始的那一场，
 * 这样 23 点测过后，次日凌晨不会再测一次。
 */
export function getPeakSessionDate(
  peak: PeakHoursConfig,
  now: Date = new Date(),
): string {
  const { year, month, day, hour } = getZonedParts(now, peak.timezone);
  const crossesMidnight = peak.startHour > peak.endHour;
  const date = new Date(
    Date.UTC(
      year,
      month - 1,
      day - (crossesMidnight && hour < peak.endHour ? 1 : 0),
    ),
  );
  return date.toISOString().slice(0, 10);
}

/** 现在是否该做高峰测速：心跳和高峰测速都启用、在高峰时段内、这一场还没测过。 */
export function isPeakProbeDue(
  heartbeatConfig: SourceHeartbeatConfig,
  now: Date = new Date(),
): boolean {
  const peak = normalizePeakHoursConfig(heartbeatConfig.peakHours);
  if (!heartbeatConfig.enabled || !peak.enabled) return false;
  if (!isWithinPeakHours(peak, now)) return false;
  if (!peak.lastRunAt) return true;
  const lastRun = new Date(peak.lastRunAt);
  if (Number.isNaN(lastRun.getTime())) return true;
  return getPeakSessionDate(peak, lastRun) !== getPeakSessionDate(peak, now);
}

export function normalizeSourceHeartbeatConfig(
  raw?: Partial<SourceHeartbeatConfig> | null,
): SourceHeartbeatConfig {
  const defaults = getDefaultSourceHeartbeatConfig();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const intervalMinutes = Number(raw.intervalMinutes);
  const minValidSources = Number(raw.minValidSources);
  const timeoutMs = Number(raw.timeoutMs);

  const normalized: SourceHeartbeatConfig = {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    intervalMinutes:
      Number.isFinite(intervalMinutes) && intervalMinutes >= 5
        ? Math.min(1440, Math.round(intervalMinutes))
        : defaults.intervalMinutes,
    minValidSources:
      Number.isFinite(minValidSources) && minValidSources >= 1
        ? Math.min(100, Math.round(minValidSources))
        : defaults.minValidSources,
    timeoutMs:
      Number.isFinite(timeoutMs) && timeoutMs >= 2000
        ? Math.min(30000, Math.round(timeoutMs))
        : defaults.timeoutMs,
    peakHours: normalizePeakHoursConfig(raw.peakHours),
  };

  if (typeof raw.lastRunAt === 'string' && raw.lastRunAt) {
    normalized.lastRunAt = raw.lastRunAt;
  }
  if (raw.lastSummary && typeof raw.lastSummary === 'object') {
    normalized.lastSummary = raw.lastSummary;
  }

  return normalized;
}

export function getDefaultSourcePoolConfig(): SourcePoolConfig {
  return {
    enabled: true,
    subscriptions: [
      {
        name: 'hafrey1 jin18',
        url: 'https://raw.githubusercontent.com/hafrey1/LunaTV-config/refs/heads/main/jin18.txt',
        enabled: true,
      },
      {
        name: 'DaLongZhuaZi sub',
        url: 'https://raw.githubusercontent.com/DaLongZhuaZi/moontv-config/main/sub.txt',
        enabled: true,
      },
    ],
    targetActive: MAX_SEARCH_SOURCES,
    syncIntervalHours: 24,
  };
}

export function normalizeSourcePoolConfig(
  raw?: Partial<SourcePoolConfig> | null,
): SourcePoolConfig {
  const defaults = getDefaultSourcePoolConfig();
  if (!raw || typeof raw !== 'object') {
    return {
      ...defaults,
      subscriptions: defaults.subscriptions.map(subscriptionIdentity),
    };
  }

  const targetActive = Number(raw.targetActive);
  const syncIntervalHours = Number(raw.syncIntervalHours);

  const subscriptions = Array.isArray(raw.subscriptions)
    ? raw.subscriptions.flatMap((sub, index) => {
        const url = typeof sub?.url === 'string' ? sub.url.trim() : '';
        if (!isHttpSourceApi(url)) return [];
        const name =
          (typeof sub.name === 'string' && sub.name.trim()) ||
          url.replace(/^https?:\/\//i, '').split('/')[0];
        return [
          {
            ...subscriptionIdentity(sub, index),
            name,
            url,
            enabled: sub.enabled !== false,
            ...(typeof sub.lastValidCount === 'number' && {
              lastValidCount: sub.lastValidCount,
            }),
            ...(typeof sub.lastSuccessAt === 'string' && {
              lastSuccessAt: sub.lastSuccessAt,
            }),
            ...(typeof sub.lastAttemptAt === 'string' && {
              lastAttemptAt: sub.lastAttemptAt,
            }),
            ...(typeof sub.failureCount === 'number' && {
              failureCount: sub.failureCount,
            }),
            ...(typeof sub.nextRetryAt === 'string' && {
              nextRetryAt: sub.nextRetryAt,
            }),
            ...(typeof sub.lastError === 'string' && {
              lastError: sub.lastError,
            }),
          },
        ];
      })
    : defaults.subscriptions.map(subscriptionIdentity);

  const normalized: SourcePoolConfig = {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    subscriptions,
    observationOnly: raw.observationOnly === true,
    evictions: raw.evictions || {},
    waiting: raw.waiting || [],
    decisionHistory: raw.decisionHistory || [],
    targetActive:
      Number.isFinite(targetActive) && targetActive >= 1
        ? Math.min(100, Math.round(targetActive))
        : defaults.targetActive,
    syncIntervalHours:
      Number.isFinite(syncIntervalHours) && syncIntervalHours >= 1
        ? Math.min(720, Math.round(syncIntervalHours))
        : defaults.syncIntervalHours,
  };

  if (typeof raw.lastSyncAt === 'string' && raw.lastSyncAt) {
    normalized.lastSyncAt = raw.lastSyncAt;
  }
  if (typeof raw.lastRunAt === 'string' && raw.lastRunAt) {
    normalized.lastRunAt = raw.lastRunAt;
  }
  if (raw.lastSummary && typeof raw.lastSummary === 'object') {
    normalized.lastSummary = raw.lastSummary;
  }

  return normalized;
}

export function isHttpSourceApi(api?: string): boolean {
  return typeof api === 'string' && /^https?:\/\//i.test(api.trim());
}

export function buildHeartbeatUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.trim();
  try {
    const url = new URL(trimmed);
    url.searchParams.set('ac', 'videolist');
    url.searchParams.set('pg', '1');
    return url.toString();
  } catch {
    const separator = trimmed.includes('?') ? '&' : '?';
    return `${trimmed}${separator}ac=videolist&pg=1`;
  }
}

export function isHeartbeatDue(
  heartbeatConfig: SourceHeartbeatConfig,
  nowMs = Date.now(),
): boolean {
  if (!heartbeatConfig.enabled) return false;
  if (!heartbeatConfig.lastRunAt) return true;
  const lastRunMs = Date.parse(heartbeatConfig.lastRunAt);
  if (!Number.isFinite(lastRunMs)) return true;
  return nowMs - lastRunMs >= heartbeatConfig.intervalMinutes * 60 * 1000;
}

/** 从苹果 CMS V10 list 响应中提取第一条可测速的 .m3u8 播放地址 */
export function extractFirstM3u8UrlFromVodList(list: unknown[]): string | null {
  for (const item of list.slice(0, 5)) {
    const playUrl = (item as { vod_play_url?: unknown })?.vod_play_url;
    if (typeof playUrl !== 'string' || !playUrl) continue;
    const match = playUrl.match(
      /https?:\/\/[^#$'"\s]+?\.m3u8(?:\?[^#$'"\s]*)?/i,
    );
    if (match?.[0]) return match[0];
  }
  return null;
}

/**
 * 抽测 m3u8 首个媒体分片前 1MB 的下载吞吐量（Mbps）。
 * 测的是「服务器 → 视频 CDN」的速度，只用于排序，不用于判定失效。
 */
export async function probeM3u8Throughput(
  m3u8Url: string,
  timeoutMs: number,
  fetcher: typeof guardedFetch = guardedFetch,
): Promise<{
  ok: boolean;
  speedMbps?: number;
  height?: number;
  message?: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('Timeout', 'TimeoutError')),
    timeoutMs,
  );
  const mediaHeaders = {
    'User-Agent': DEFAULT_HEARTBEAT_HEADERS['User-Agent'],
    Accept: '*/*',
  };
  // 放在 try 外：分片已开始传输后超时，按已收到的数据算速度，不判失效
  let height: number | undefined;
  let segStart = 0;
  let bytesRead = 0;
  const measuredSpeed = () => {
    const elapsedSec = Math.max(0.05, (Date.now() - segStart) / 1000);
    return Math.round(((bytesRead * 8) / 1_000_000 / elapsedSec) * 100) / 100;
  };

  try {
    let playlistUrl = m3u8Url;
    let playlistResp = await fetcher(playlistUrl, {
      cache: 'no-store',
      headers: mediaHeaders,
      signal: controller.signal,
    });
    if (!playlistResp.ok) {
      return { ok: false, message: `m3u8 HTTP ${playlistResp.status}` };
    }

    playlistUrl = playlistResp.url || playlistUrl;
    let lines = (await playlistResp.text())
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    // 只看视频流的声明，避免把音轨、字幕或缩略图当成视频。
    let variantLine: string | undefined;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
      const next = lines[i + 1];
      if (!next || next.startsWith('#')) continue;
      const level = Number(lines[i].match(/RESOLUTION=\d+x(\d+)/i)?.[1]) || 0;
      if (!variantLine || level > (height || 0)) {
        variantLine = next;
        height = level || undefined;
      }
    }
    variantLine ??= lines.find(
      (l) => !l.startsWith('#') && /\.m3u8(\?|$)/i.test(l),
    );
    if (variantLine) {
      playlistUrl = new URL(variantLine, playlistUrl).toString();
      playlistResp = await fetcher(playlistUrl, {
        cache: 'no-store',
        headers: mediaHeaders,
        signal: controller.signal,
      });
      if (!playlistResp.ok) {
        return { ok: false, message: `子 m3u8 HTTP ${playlistResp.status}` };
      }
      playlistUrl = playlistResp.url || playlistUrl;
      lines = (await playlistResp.text())
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    }

    const firstSegLine = lines.find((l) => !l.startsWith('#'));
    if (!firstSegLine) {
      return { ok: false, message: 'm3u8 无可用分片' };
    }

    const segUrl = new URL(firstSegLine, playlistUrl).toString();
    const segResp = await fetcher(segUrl, {
      cache: 'no-store',
      headers: {
        ...mediaHeaders,
        Range: `bytes=0-${CDN_SAMPLE_TARGET_BYTES - 1}`,
      },
      signal: controller.signal,
    });
    if (!segResp.ok) {
      return { ok: false, message: `分片 HTTP ${segResp.status}` };
    }
    // 从收到响应头开始计时，排除 DNS、建连和首字节等待，只算传输速度
    segStart = Date.now();

    if (segResp.body && typeof segResp.body.getReader === 'function') {
      const reader = segResp.body.getReader();
      try {
        while (bytesRead < CDN_SAMPLE_TARGET_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesRead += value?.byteLength || 0;
          if (bytesRead >= CDN_SAMPLE_MAX_BYTES) break;
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    } else {
      const buf = await segResp.arrayBuffer();
      bytesRead = buf.byteLength;
    }

    if (bytesRead === 0) return { ok: false, message: '媒体分片为空' };
    return { ok: true, speedMbps: measuredSpeed(), height };
  } catch (error) {
    if (isLocalHttpFailure(error)) throw error;
    if (segStart && bytesRead > 0) {
      return { ok: true, speedMbps: measuredSpeed(), height };
    }
    const err = error as { name?: string; code?: number; message?: string };
    const isAbort =
      err?.name === 'AbortError' ||
      err?.code === 20 ||
      Boolean(err?.message?.includes('aborted'));
    return {
      ok: false,
      message: isAbort
        ? '视频 CDN 测速超时'
        : err?.message || '视频 CDN 不可达',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeVideoSource(
  source: VideoSourceEntry,
  timeoutMs = 8000,
  transport: { cms: typeof guardedFetch; media: typeof guardedFetch } = {
    cms: guardedFetch,
    media: guardedFetch,
  },
): Promise<SourceHeartbeatProbeResult> {
  if (!isHttpSourceApi(source.api)) {
    return {
      key: source.key,
      name: source.name,
      valid: true,
      skipped: true,
      status: 'skipped',
      message: '非 HTTP 接口，跳过心跳检测',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('Timeout', 'TimeoutError')),
    timeoutMs,
  );
  const startedAt = Date.now();

  try {
    const response = await transport.cms(buildHeartbeatUrl(source.api), {
      cache: 'no-store',
      headers: DEFAULT_HEARTBEAT_HEADERS,
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      return {
        key: source.key,
        name: source.name,
        valid: false,
        status: 'invalid',
        message: `HTTP ${response.status}`,
        latencyMs,
      };
    }

    const text = (await response.text()).trim().replace(/^\uFEFF/, '');
    if (!text) {
      return {
        key: source.key,
        name: source.name,
        valid: false,
        status: 'invalid',
        message: '返回内容为空',
        latencyMs,
      };
    }

    let data: { list?: unknown };
    try {
      data = JSON.parse(text) as { list?: unknown };
    } catch {
      return {
        key: source.key,
        name: source.name,
        valid: false,
        status: 'invalid',
        message: '返回非有效 JSON',
        latencyMs,
      };
    }

    if (!Array.isArray(data?.list) || data.list.length === 0) {
      return {
        key: source.key,
        name: source.name,
        valid: false,
        status: 'invalid',
        message: 'list 字段缺失或为空',
        latencyMs,
      };
    }

    const samples = sampleCatalogHeights(data.list);
    const sampleM3u8 = extractFirstM3u8UrlFromVodList(data.list);
    if (sampleM3u8) {
      const cdn = await playbackRuntime
        .backgroundCheck(() =>
          probeM3u8Throughput(
            sampleM3u8,
            Math.max(timeoutMs, 8000),
            transport.media,
          ),
        )
        .catch(() => null);
      // 排队超时不是源失效，跳过本次检测，避免误禁用。
      if (!cdn)
        return {
          key: source.key,
          name: source.name,
          valid: true,
          skipped: true,
          status: 'skipped',
          message: '正在播放或测速繁忙，跳过本轮',
        };

      if (!cdn.ok) {
        return {
          key: source.key,
          name: source.name,
          valid: false,
          status: 'invalid',
          message: cdn.message || '视频 CDN 不可用',
          latencyMs,
        };
      }
      return {
        key: source.key,
        name: source.name,
        valid: true,
        status: 'valid',
        message: `正常 (${cdn.speedMbps ?? '-'} Mbps, ${latencyMs}ms)`,
        latencyMs,
        playbackStatus: 'passed',
        speedMbps: cdn.speedMbps,
        height: cdn.height,
        samples,
      };
    }

    return {
      key: source.key,
      name: source.name,
      valid: true,
      status: 'valid',
      playbackStatus: 'unverified',
      samples,
      message: `正常 (${data.list.length} 条, ${latencyMs}ms)`,
      latencyMs,
    };
  } catch (error) {
    if (isLocalHttpFailure(error))
      return {
        key: source.key,
        name: source.name,
        valid: false,
        skipped: true,
        status: 'skipped',
        message: '本地请求队列繁忙或已取消，跳过本轮',
      };
    const latencyMs = Date.now() - startedAt;
    const err = error as { name?: string; code?: number; message?: string };
    const isAbort =
      err?.name === 'AbortError' ||
      err?.code === 20 ||
      Boolean(err?.message?.includes('aborted'));

    return {
      key: source.key,
      name: source.name,
      valid: false,
      status: 'invalid',
      message: isAbort ? '请求超时' : err?.message || '连接失败',
      latencyMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex++];
      await worker(item);
    }
  });
  await Promise.allSettled(workers);
}

/**
 * 启用中且最近一次心跳不是失效的源数量。
 * 未检测过的新源和跳过检测的非 HTTP 源视为有效；
 * 已失败但还没达到禁用次数的源不计入，以便提前告警。
 */
export function countActiveValidSources(
  sources: Pick<
    VideoSourceEntry,
    | 'disabled'
    | 'subscriptionSuspended'
    | 'lastHeartbeatStatus'
    | 'lastPlaybackAt'
    | 'playbackStatus'
  >[],
  nowMs = Date.now(),
): number {
  return sources.filter(
    (source) =>
      !source.disabled &&
      !source.subscriptionSuspended &&
      source.playbackStatus === 'passed' &&
      recentEvidence(source.lastPlaybackAt, nowMs),
  ).length;
}

export function recordPlaybackEvidence(
  source: VideoSourceEntry,
  result: SourceHeartbeatProbeResult,
  at: string,
  peak = false,
): void {
  if (result.skipped) return;
  if (
    source.tvboxManaged &&
    !tvboxAdmissionCurrent(source, Date.parse(at)) &&
    result.valid
  ) {
    source.playbackStatus = 'unverified';
    return;
  }
  if (
    source.tvboxManaged &&
    result.valid &&
    result.playbackStatus === 'unverified' &&
    source.playbackStatus === 'passed'
  )
    return;
  source.playbackStatus =
    result.playbackStatus || (result.valid ? 'unverified' : 'failed');
  if (source.playbackStatus === 'unverified') return;
  if (source.playbackStatus === 'passed') {
    source.lastPlaybackAt = at;
    delete source.verificationStartedAt;
  }
  source.playbackHistory = [
    ...(source.playbackHistory || []),
    {
      at,
      passed: source.playbackStatus === 'passed',
      speedMbps: result.speedMbps,
      height: result.height,
      peak,
    },
  ].slice(-SOURCE_POOL_POLICY.historySize);
}

// 同一进程内只允许一轮持久化心跳同时进行（定时任务与后台手动触发可能撞车）

/**
 * 对视频源执行一轮心跳测活：
 * - 连续失败 DISABLE_AFTER_FAILURES 次才自动禁用，并标记 disabledByHeartbeat = true
 * - 成功一次即清零失败计数；被心跳自动禁用的源随之重新启用（不覆盖管理员手动禁用）
 * - 有效源数量低于 minValidSources 时标记 lowSourceWarning
 *
 * 传入 getLatestConfig 时，测完后重新读取最新配置，只把心跳字段写进去，
 * 避免覆盖管理员在检测期间所做的修改。
 */
export function runSourceHeartbeat(
  config: AdminConfig,
  options: {
    probeFn?: SourceProbeFn;
    concurrency?: number;
    now?: Date;
    getLatestConfig?: () => Promise<AdminConfig>;
    persistConfig?: (config: AdminConfig) => Promise<unknown>;
    scheduled?: boolean;
    /** 高峰测速：测速结果额外写入 lastPeakSpeedMbps / lastPeakAt，并记下这一场已测 */
    peak?: boolean;
  } = {},
): Promise<SourceHeartbeatRunResult> {
  if (!options.getLatestConfig) {
    return executeSourceHeartbeat(config, options);
  }
  return enqueueSourceTask(async () => {
    const fresh =
      options.persistConfig && options.getLatestConfig
        ? await options.getLatestConfig()
        : config;
    const heartbeat = normalizeSourceHeartbeatConfig(
      fresh.SourceHeartbeatConfig,
    );
    const at = options.now?.getTime() ?? Date.now();
    if (options.scheduled && !options.peak && !isHeartbeatDue(heartbeat, at)) {
      const activeValidCount = countActiveValidSources(
        fresh.SourceConfig || [],
        at,
      );
      const lowSourceWarning = activeValidCount < heartbeat.minValidSources;
      return {
        config: fresh,
        results: [],
        activeValidCount,
        lowSourceWarning,
        summary: {
          total: fresh.SourceConfig?.length || 0,
          checked: 0,
          skipped: 0,
          valid: 0,
          invalid: 0,
          activeValidCount,
          disabledKeys: [],
          enabledKeys: [],
          lowSourceWarning,
        },
      };
    }
    const result = await executeSourceHeartbeat(fresh, options);
    if (options.persistConfig) await options.persistConfig(result.config);
    return result;
  });
}

async function executeSourceHeartbeat(
  config: AdminConfig,
  options: {
    probeFn?: SourceProbeFn;
    concurrency?: number;
    now?: Date;
    getLatestConfig?: () => Promise<AdminConfig>;
    persistConfig?: (config: AdminConfig) => Promise<unknown>;
    scheduled?: boolean;
    peak?: boolean;
  },
): Promise<SourceHeartbeatRunResult> {
  const probeFn = options.probeFn || probeVideoSource;
  const concurrency = options.concurrency || HEARTBEAT_CONCURRENCY;
  const nowIso = (options.now || new Date()).toISOString();

  const isEligible = (source: VideoSourceEntry) =>
    !source.subscriptionSuspended &&
    (!source.disabled || source.disabledByHeartbeat === true);

  // 仅检测：当前启用的源，或由心跳自动禁用的源；管理员手动禁用的源保持不动
  const snapshotSources = Array.isArray(config.SourceConfig)
    ? config.SourceConfig
    : [];
  const snapshotHeartbeatConfig = normalizeSourceHeartbeatConfig(
    config.SourceHeartbeatConfig,
  );
  const targets = snapshotSources.filter(isEligible);

  const results: SourceHeartbeatProbeResult[] = [];
  await runWithConcurrency(targets, concurrency, async (source) => {
    results.push(await probeFn(source, snapshotHeartbeatConfig.timeoutMs));
  });

  // 写回目标：最新配置（若提供），否则就是传入的配置
  const target = options.getLatestConfig
    ? await options.getLatestConfig()
    : config;
  const heartbeatConfig = normalizeSourceHeartbeatConfig(
    target.SourceHeartbeatConfig,
  );
  const sources = Array.isArray(target.SourceConfig) ? target.SourceConfig : [];
  const byKey = new Map(sources.map((source) => [source.key, source]));

  let checked = 0;
  let skipped = 0;
  let validCount = 0;
  let invalidCount = 0;
  const disabledKeys: string[] = [];
  const enabledKeys: string[] = [];

  for (const result of results) {
    if (result.skipped) {
      skipped += 1;
      continue;
    }
    checked += 1;
    if (result.valid) validCount += 1;
    else invalidCount += 1;

    const source = byKey.get(result.key);
    // 检测期间被删除，或被管理员手动禁用的源不再改动
    if (
      !source ||
      !isEligible(source) ||
      snapshotSources.find((s) => s.key === result.key)?.api !== source.api ||
      snapshotSources.find((s) => s.key === result.key)?.tvboxManaged !==
        source.tvboxManaged ||
      snapshotSources.find((s) => s.key === result.key)?.endpointRevision !==
        source.endpointRevision ||
      Date.parse(source.lastHeartbeatAt || '') > Date.parse(nowIso)
    )
      continue;
    recordPlaybackEvidence(source, result, nowIso, options.peak);

    source.lastHeartbeatAt = nowIso;
    source.lastHeartbeatStatus = result.valid ? 'valid' : 'invalid';
    source.lastHeartbeatMessage = result.message;
    source.lastHeartbeatLatencyMs =
      result.valid && typeof result.latencyMs === 'number'
        ? result.latencyMs
        : undefined;
    recordQualitySamples(source, result);
    source.lastHeartbeatSpeedMbps =
      result.valid && typeof result.speedMbps === 'number'
        ? result.speedMbps
        : undefined;
    if (options.peak) {
      source.lastPeakSpeedMbps = source.lastHeartbeatSpeedMbps;
      source.lastPeakAt =
        source.lastPeakSpeedMbps === undefined ? undefined : nowIso;
    }

    if (result.valid) {
      source.heartbeatFailCount = 0;
      if (
        source.disabled &&
        source.disabledByHeartbeat &&
        source.playbackStatus === 'passed'
      ) {
        source.disabled = false;
        source.disabledByHeartbeat = false;
        enabledKeys.push(source.key);
      }
    } else {
      source.heartbeatFailCount = (source.heartbeatFailCount || 0) + 1;
      if (
        !source.disabled &&
        source.heartbeatFailCount >= DISABLE_AFTER_FAILURES
      ) {
        source.disabled = true;
        source.disabledByHeartbeat = true;
        disabledKeys.push(source.key);
      }
    }
  }

  const activeValidCount = countActiveValidSources(sources, Date.parse(nowIso));
  const lowSourceWarning = activeValidCount < heartbeatConfig.minValidSources;

  const summary: SourceHeartbeatSummary = {
    total: sources.length,
    checked,
    skipped,
    valid: validCount,
    invalid: invalidCount,
    activeValidCount,
    disabledKeys,
    enabledKeys,
    lowSourceWarning,
  };

  target.SourceHeartbeatConfig = {
    ...heartbeatConfig,
    ...(options.peak && {
      peakHours: {
        ...normalizePeakHoursConfig(heartbeatConfig.peakHours),
        lastRunAt: nowIso,
      },
    }),
    lastRunAt: nowIso,
    lastSummary: summary,
  };

  return {
    config: target,
    summary,
    results,
    activeValidCount,
    lowSourceWarning,
  };
}
