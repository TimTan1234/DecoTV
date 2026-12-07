import type {
  AdminConfig,
  SourceHeartbeatConfig,
  SourceHeartbeatSummary,
} from './admin.types';

export type VideoSourceEntry = AdminConfig['SourceConfig'][number];

export interface SourceHeartbeatProbeResult {
  key: string;
  name: string;
  valid: boolean;
  skipped?: boolean;
  status: 'valid' | 'invalid' | 'skipped';
  message: string;
  latencyMs?: number;
  speedMbps?: number;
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
  minSpeedMbps?: number,
) => Promise<SourceHeartbeatProbeResult>;

const DEFAULT_HEARTBEAT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

const HEARTBEAT_CONCURRENCY = 6;

export const MAX_SEARCH_SOURCES = Math.max(
  1,
  Number(process.env.MAX_SEARCH_SOURCES) || 10,
);

export const DEFAULT_MIN_SPEED_MBPS = (() => {
  const raw = Number(process.env.SOURCE_HEARTBEAT_MIN_MBPS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 1.5;
})();

const CDN_SAMPLE_TARGET_BYTES = 256 * 1024;
const CDN_SAMPLE_MAX_BYTES = 512 * 1024;

export interface QualityRankableSource {
  key: string;
  disabled?: boolean;
  lastHeartbeatStatus?: 'valid' | 'invalid';
  lastHeartbeatLatencyMs?: number;
  lastHeartbeatSpeedMbps?: number;
}

/**
 * 按视频源质量排序（不修改原数组）：
 * 1. 心跳有效 > 未检测 > 心跳失效
 * 2. 同状态下视频 CDN 实测吞吐量越高越靠前
 * 3. 吞吐量相同或未测时，API 延迟越低越靠前（未测保持原相对顺序）
 */
export function rankSourcesByQuality<T extends QualityRankableSource>(
  sources: T[],
): T[] {
  const statusRank = (status?: 'valid' | 'invalid'): number => {
    if (status === 'valid') return 0;
    if (status === 'invalid') return 2;
    return 1;
  };

  return sources
    .map((source, index) => ({ source, index }))
    .sort((a, b) => {
      const statusDiff =
        statusRank(a.source.lastHeartbeatStatus) -
        statusRank(b.source.lastHeartbeatStatus);
      if (statusDiff !== 0) return statusDiff;

      const aSpeed =
        typeof a.source.lastHeartbeatSpeedMbps === 'number' &&
        Number.isFinite(a.source.lastHeartbeatSpeedMbps)
          ? a.source.lastHeartbeatSpeedMbps
          : -1;
      const bSpeed =
        typeof b.source.lastHeartbeatSpeedMbps === 'number' &&
        Number.isFinite(b.source.lastHeartbeatSpeedMbps)
          ? b.source.lastHeartbeatSpeedMbps
          : -1;
      if (aSpeed !== bSpeed) return bSpeed - aSpeed;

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
    minSpeedMbps: DEFAULT_MIN_SPEED_MBPS,
  };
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
  const minSpeedMbps = Number(raw.minSpeedMbps);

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
    minSpeedMbps:
      Number.isFinite(minSpeedMbps) && minSpeedMbps >= 0
        ? Math.min(50, Math.round(minSpeedMbps * 10) / 10)
        : defaults.minSpeedMbps,
  };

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
    const match = playUrl.match(/https?:\/\/[^#$'"\s]+?\.m3u8(?:\?[^#$'"\s]*)?/i);
    if (match?.[0]) return match[0];
  }
  return null;
}

/** 抽测 m3u8 首个媒体分片前 256KB 的真实下载吞吐量（Mbps） */
async function probeM3u8Throughput(
  m3u8Url: string,
  timeoutMs: number,
): Promise<{ ok: boolean; speedMbps?: number; message?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const mediaHeaders = {
    'User-Agent': DEFAULT_HEARTBEAT_HEADERS['User-Agent'],
    Accept: '*/*',
  };

  try {
    let playlistUrl = m3u8Url;
    let playlistResp = await fetch(playlistUrl, {
      cache: 'no-store',
      headers: mediaHeaders,
      signal: controller.signal,
    });
    if (!playlistResp.ok) {
      return { ok: false, message: `m3u8 HTTP ${playlistResp.status}` };
    }

    let lines = (await playlistResp.text())
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    // Master playlist: 跟进首个子 m3u8
    const variantLine = lines.find(
      (l) => !l.startsWith('#') && /\.m3u8(\?|$)/i.test(l),
    );
    if (variantLine) {
      playlistUrl = new URL(variantLine, playlistUrl).toString();
      playlistResp = await fetch(playlistUrl, {
        cache: 'no-store',
        headers: mediaHeaders,
        signal: controller.signal,
      });
      if (!playlistResp.ok) {
        return { ok: false, message: `子 m3u8 HTTP ${playlistResp.status}` };
      }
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
    const segStart = Date.now();
    const segResp = await fetch(segUrl, {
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

    let bytesRead = 0;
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

    const elapsedSec = Math.max(0.05, (Date.now() - segStart) / 1000);
    const speedMbps =
      Math.round(((bytesRead * 8) / 1_000_000 / elapsedSec) * 100) / 100;
    return { ok: true, speedMbps };
  } catch (error) {
    const err = error as { name?: string; code?: number; message?: string };
    const isAbort =
      err?.name === 'AbortError' ||
      err?.code === 20 ||
      Boolean(err?.message?.includes('aborted'));
    return {
      ok: false,
      message: isAbort ? '视频 CDN 测速超时' : err?.message || '视频 CDN 不可达',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeVideoSource(
  source: VideoSourceEntry,
  timeoutMs = 8000,
  minSpeedMbps = DEFAULT_MIN_SPEED_MBPS,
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
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetch(buildHeartbeatUrl(source.api), {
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

    const sampleM3u8 = extractFirstM3u8UrlFromVodList(data.list);
    if (sampleM3u8 && minSpeedMbps > 0) {
      const cdn = await probeM3u8Throughput(
        sampleM3u8,
        Math.max(timeoutMs, 8000),
      );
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
      if (typeof cdn.speedMbps === 'number' && cdn.speedMbps < minSpeedMbps) {
        return {
          key: source.key,
          name: source.name,
          valid: false,
          status: 'invalid',
          message: `视频 CDN 过慢 (${cdn.speedMbps} Mbps < ${minSpeedMbps} Mbps)`,
          latencyMs,
          speedMbps: cdn.speedMbps,
        };
      }
      return {
        key: source.key,
        name: source.name,
        valid: true,
        status: 'valid',
        message: `正常 (${cdn.speedMbps ?? '-'} Mbps, ${latencyMs}ms)`,
        latencyMs,
        speedMbps: cdn.speedMbps,
      };
    }

    return {
      key: source.key,
      name: source.name,
      valid: true,
      status: 'valid',
      message: `正常 (${data.list.length} 条, ${latencyMs}ms)`,
      latencyMs,
    };
  } catch (error) {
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

async function runWithConcurrency<T>(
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
 * 对视频源执行一轮心跳测活：
 * - 失效源自动禁用并标记 disabledByHeartbeat = true
 * - 仅对被心跳自动禁用的源，在恢复有效时自动重新启用（不覆盖管理员手动禁用）
 * - 统计有效源数量并在低于 minValidSources 时标记 lowSourceWarning
 */
export async function runSourceHeartbeat(
  config: AdminConfig,
  options: {
    probeFn?: SourceProbeFn;
    concurrency?: number;
    now?: Date;
  } = {},
): Promise<SourceHeartbeatRunResult> {
  const heartbeatConfig = normalizeSourceHeartbeatConfig(
    config.SourceHeartbeatConfig,
  );
  const sources = Array.isArray(config.SourceConfig) ? config.SourceConfig : [];
  const probeFn = options.probeFn || probeVideoSource;
  const concurrency = options.concurrency || HEARTBEAT_CONCURRENCY;
  const nowIso = (options.now || new Date()).toISOString();

  // 仅检测：当前启用的源，或由心跳自动禁用的源；管理员手动禁用的源保持不动
  const targets = sources.filter(
    (source) => !source.disabled || source.disabledByHeartbeat === true,
  );

  const results: SourceHeartbeatProbeResult[] = [];
  let checked = 0;
  let skipped = 0;
  let validCount = 0;
  let invalidCount = 0;
  const disabledKeys: string[] = [];
  const enabledKeys: string[] = [];

  await runWithConcurrency(targets, concurrency, async (source) => {
    const result = await probeFn(
      source,
      heartbeatConfig.timeoutMs,
      heartbeatConfig.minSpeedMbps,
    );
    results.push(result);

    if (result.skipped) {
      skipped += 1;
      return;
    }

    checked += 1;
    source.lastHeartbeatAt = nowIso;
    source.lastHeartbeatStatus = result.valid ? 'valid' : 'invalid';
    source.lastHeartbeatMessage = result.message;
    source.lastHeartbeatLatencyMs =
      result.valid && typeof result.latencyMs === 'number'
        ? result.latencyMs
        : undefined;
    source.lastHeartbeatSpeedMbps =
      result.valid && typeof result.speedMbps === 'number'
        ? result.speedMbps
        : undefined;

    if (result.valid) {
      validCount += 1;
      if (source.disabled && source.disabledByHeartbeat) {
        source.disabled = false;
        source.disabledByHeartbeat = false;
        enabledKeys.push(source.key);
      }
    } else {
      invalidCount += 1;
      if (!source.disabled) {
        source.disabled = true;
        source.disabledByHeartbeat = true;
        disabledKeys.push(source.key);
      }
    }
  });

  const activeValidCount = sources.filter((source) => !source.disabled).length;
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

  config.SourceHeartbeatConfig = {
    ...heartbeatConfig,
    lastRunAt: nowIso,
    lastSummary: summary,
  };

  return {
    config,
    summary,
    results,
    activeValidCount,
    lowSourceWarning,
  };
}
