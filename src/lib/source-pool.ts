import type {
  AdminConfig,
  PoolCandidate,
  SourcePoolConfig,
  SourcePoolSubscription,
  SourcePoolSummary,
} from './admin.types';
import {
  countActiveValidSources,
  getEffectiveSpeedMbps,
  HEARTBEAT_CONCURRENCY,
  normalizeSourceHeartbeatConfig,
  normalizeSourcePoolConfig,
  probeVideoSource,
  rankSourcesByQuality,
  recordQualitySamples,
  runWithConcurrency,
  type SourceHeartbeatProbeResult,
  type SourceProbeFn,
  sourceQualityTier,
  type VideoSourceEntry,
} from './source-heartbeat';
import {
  BLOCKED_URL_MESSAGE,
  guardedFetch,
  isPublicHttpUrl,
} from './url-guard';
import { yellowWords } from './yellow';

export const POOL_MAX_SIZE = 200;
export const POOL_PROBE_PER_RUN = 60;
export const MIN_CONSECUTIVE_VALID = 2;
export const SWAP_SPEED_RATIO = 1.3;
export const SWAP_MIN_DELTA_MBPS = 1;
export const MAX_SWAPS_PER_RUN = 2;
/** 候选连续失败多少次后从池里移除（demoted 也适用） */
export const PRUNE_AFTER_FAILURES = 6;
const SUBSCRIPTION_TIMEOUT_MS = 15000;
const SUBSCRIPTION_MAX_CHARS = 5 * 1024 * 1024;

export const DEMOTED_ORIGIN = 'demoted';

function blockedProbeResult(
  source: VideoSourceEntry,
): SourceHeartbeatProbeResult {
  return {
    key: source.key,
    name: source.name,
    valid: false,
    status: 'invalid',
    message: BLOCKED_URL_MESSAGE,
  };
}

// ---------------------------------------------------------------- 订阅解析

export interface SubscriptionSite {
  key: string;
  name: string;
  api: string;
  detail?: string;
  is_adult?: unknown;
}

/** base58 文本 → 原文。配置订阅与源池订阅共用。 */
export async function decodeBase58Config(content: string): Promise<string> {
  const bs58 = (await import('bs58')).default;
  return new TextDecoder().decode(bs58.decode(content.trim()));
}

/** 解析订阅内容：JSON（{ api_site: {...} }）或 base58 编码的同结构文本。 */
export async function parseSubscriptionSites(
  content: string,
): Promise<SubscriptionSite[]> {
  const text = content.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = JSON.parse(await decodeBase58Config(text));
  }

  const apiSite = (parsed as { api_site?: unknown } | null)?.api_site;
  if (!apiSite || typeof apiSite !== 'object') return [];

  return Object.entries(apiSite as Record<string, unknown>).flatMap(
    ([key, site]) => {
      const s = site as Partial<SubscriptionSite> | null;
      if (!s || typeof s !== 'object' || typeof s.api !== 'string') return [];
      return [
        {
          key,
          name: typeof s.name === 'string' && s.name ? s.name : key,
          api: s.api.trim(),
          detail: typeof s.detail === 'string' ? s.detail : undefined,
          is_adult: s.is_adult,
        },
      ];
    },
  );
}

// 与 useSourceFilter / proxy/cms 里的成人标记判定保持一致
function isAdultFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  }
  return false;
}

// 订阅里很多成人源没有 is_adult 标记，只在名称里带 🔞 或关键词；yellowWords 是给分类名用的，覆盖不到
const ADULT_NAME_PATTERN = /🔞|18\+|成人|色情|黄色|老色|色猫|黄av|souav|porn/i;

/** 成人源：is_adult 标记，或名称命中项目的成人词表（yellowWords）及 ADULT_NAME_PATTERN。 */
export function isAdultSite(site: SubscriptionSite): boolean {
  if (isAdultFlag(site.is_adult)) return true;
  if (ADULT_NAME_PATTERN.test(site.name)) return true;
  const name = site.name.toLowerCase();
  return yellowWords.some((word) => name.includes(word.toLowerCase()));
}

/** 订阅条目是否可进候选池：非成人、http(s)、公网地址。 */
export function isAcceptableSite(site: SubscriptionSite): boolean {
  return !isAdultSite(site) && isPublicHttpUrl(site.api);
}

/** 规范化 API 地址用于去重：忽略协议、大小写、末尾斜杠。 */
export function normalizeApiUrl(api: string): string {
  try {
    const url = new URL(api.trim());
    return `${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  } catch {
    return api.trim().toLowerCase();
  }
}

export function collidesWithSources(
  candidate: Pick<PoolCandidate, 'key' | 'api'>,
  sources: Pick<VideoSourceEntry, 'key' | 'api'>[],
): boolean {
  const api = normalizeApiUrl(candidate.api);
  return sources.some(
    (s) => s.key === candidate.key || normalizeApiUrl(s.api) === api,
  );
}

type SubscriptionFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface FetchedSubscription {
  name: string;
  sites: SubscriptionSite[];
}

/**
 * 把已拉取的订阅同步进候选池（纯函数，不改入参）：
 * - 新条目加入（上限 POOL_MAX_SIZE；key 或 API 重复的，先到的订阅胜出）
 * - 已有候选更新 name、detail
 * - 订阅里消失（或现在被判为成人/内网）的候选移除；demoted 来源、拉取失败或被停用的订阅不动
 * - 已存在于正式源（key 或 API 相同）的候选移除
 * - 来源订阅已被删除的候选移除
 */
export function applySubscriptionSync(
  pool: PoolCandidate[],
  formal: VideoSourceEntry[],
  fetched: FetchedSubscription[],
  knownSubscriptionNames: string[],
): { pool: PoolCandidate[]; added: number; removed: number } {
  const known = new Set(knownSubscriptionNames);
  const listings = new Map<string, Map<string, SubscriptionSite>>();
  for (const sub of fetched) {
    const map = listings.get(sub.name) || new Map();
    for (const site of sub.sites) {
      if (isAcceptableSite(site)) map.set(site.key, site);
    }
    listings.set(sub.name, map);
  }

  const next: PoolCandidate[] = [];
  let removed = 0;
  for (const candidate of pool) {
    if (collidesWithSources(candidate, formal)) {
      removed += 1;
      continue;
    }
    if (candidate.origin === DEMOTED_ORIGIN) {
      next.push(candidate);
      continue;
    }
    if (!known.has(candidate.origin)) {
      removed += 1;
      continue;
    }
    const listing = listings.get(candidate.origin);
    if (!listing) {
      next.push(candidate); // 拉取失败或订阅被停用：保持原样
      continue;
    }
    const site = listing.get(candidate.key);
    if (!site) {
      removed += 1;
      continue;
    }
    next.push({ ...candidate, name: site.name, detail: site.detail });
  }

  let added = 0;
  for (const sub of fetched) {
    for (const site of sub.sites) {
      if (next.length >= POOL_MAX_SIZE) break;
      if (!isAcceptableSite(site)) continue;
      if (
        collidesWithSources(site, formal) ||
        collidesWithSources(site, next)
      ) {
        continue;
      }
      next.push({
        key: site.key,
        name: site.name,
        api: site.api,
        ...(site.detail ? { detail: site.detail } : {}),
        from: 'custom',
        disabled: false,
        is_adult: false,
        origin: sub.name,
      });
      added += 1;
    }
  }

  return { pool: next, added, removed };
}

async function fetchSubscription(
  sub: SourcePoolSubscription,
  fetchFn: SubscriptionFetch,
): Promise<SubscriptionSite[]> {
  if (!isPublicHttpUrl(sub.url)) {
    throw new Error('订阅地址不是公网 http(s) 地址');
  }
  const response = await fetchFn(sub.url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(SUBSCRIPTION_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > SUBSCRIPTION_MAX_CHARS) throw new Error('订阅内容过大');
  return parseSubscriptionSites(text);
}

// ---------------------------------------------------------------- 补源 / 换优

/** 可补进正式源：最近一次有效，且连续有效 >= MIN_CONSECUTIVE_VALID 次，地址仍是公网。 */
export function isUsableCandidate(candidate: PoolCandidate): boolean {
  return (
    candidate.lastHeartbeatStatus === 'valid' &&
    (candidate.consecutiveValid || 0) >= MIN_CONSECUTIVE_VALID &&
    isPublicHttpUrl(candidate.api)
  );
}

function candidateToSource(candidate: PoolCandidate): VideoSourceEntry {
  const source: Partial<PoolCandidate> = { ...candidate };
  delete source.origin;
  delete source.consecutiveValid;
  return {
    ...(source as VideoSourceEntry),
    disabled: false,
    disabledByHeartbeat: false,
    addedByPool: true,
  };
}

function sourceToCandidate(source: VideoSourceEntry): PoolCandidate {
  const candidate: PoolCandidate = {
    ...source,
    disabled: false,
    disabledByHeartbeat: false,
    origin: DEMOTED_ORIGIN,
    consecutiveValid: 0, // 重新测满次数才有资格换回来
  };
  delete candidate.pinned;
  return candidate;
}

function brief(
  source: {
    key: string;
    name: string;
    lastHeartbeatSpeedMbps?: number;
    lastPeakSpeedMbps?: number;
    lastPeakAt?: string;
  },
  nowMs = Date.now(),
) {
  return {
    key: source.key,
    name: source.name,
    speedMbps: getEffectiveSpeedMbps(source, nowMs),
  };
}

/** 有效源数低于目标数时，从候选池按质量挑最好的补进正式源（纯函数）。 */
export function fillFromPool(
  formal: VideoSourceEntry[],
  pool: PoolCandidate[],
  targetActive: number,
): {
  formal: VideoSourceEntry[];
  pool: PoolCandidate[];
  promoted: SourcePoolSummary['promoted'];
} {
  const need = targetActive - countActiveValidSources(formal);
  if (need <= 0) return { formal, pool, promoted: [] };

  const picks = rankSourcesByQuality(
    pool.filter((c) => isUsableCandidate(c) && !collidesWithSources(c, formal)),
  ).slice(0, need);
  const picked = new Set(picks.map((c) => c.key));
  return {
    formal: [...formal, ...picks.map(candidateToSource)],
    pool: pool.filter((c) => !picked.has(c.key)),
    promoted: picks.map(brief),
  };
}

/**
 * 定期换优（纯函数）：最慢的、没锁定的启用正式源，被候选池里明显更快的候选换掉。
 * 不以标清替换高清。高清达到 5 Mbps 可替换标清，其他情况需要满足速度倍率和绝对差。
 * 速度取 getEffectiveSpeedMbps：有 3 天内的高峰测速时取高峰速度和最近一次速度中较小的。每轮最多 MAX_SWAPS_PER_RUN 个。
 * 被换下的源（带完整字段）进候选池，origin 为 demoted。
 * from === 'config' 的源不动：下次刷新配置文件会把它重新加回来。
 */
export function swapWithPool(
  formal: VideoSourceEntry[],
  pool: PoolCandidate[],
  protectedKeys: Set<string> = new Set(),
  nowMs = Date.now(),
): {
  formal: VideoSourceEntry[];
  pool: PoolCandidate[];
  swapped: SourcePoolSummary['swapped'];
} {
  const nextFormal = [...formal];
  let nextPool = [...pool];
  const swapped: SourcePoolSummary['swapped'] = [];
  const touched = new Set(protectedKeys);

  for (let i = 0; i < MAX_SWAPS_PER_RUN; i += 1) {
    const replaceable = nextFormal
      .filter(
        (s) =>
          !s.pinned &&
          !s.disabled &&
          s.from !== 'config' &&
          s.lastHeartbeatStatus === 'valid' &&
          getEffectiveSpeedMbps(s, nowMs) !== undefined &&
          !touched.has(s.key),
      )
      .sort(
        (a, b) =>
          sourceQualityTier(b) - sourceQualityTier(a) ||
          (getEffectiveSpeedMbps(a, nowMs) as number) -
            (getEffectiveSpeedMbps(b, nowMs) as number),
      );
    const candidates = rankSourcesByQuality(
      nextPool.filter(
        (c) =>
          isUsableCandidate(c) &&
          getEffectiveSpeedMbps(c, nowMs) !== undefined &&
          !collidesWithSources(c, nextFormal),
      ),
      nowMs,
    );
    let pair: { weakest: VideoSourceEntry; best: PoolCandidate } | undefined;
    for (const weakest of replaceable) {
      const slow = getEffectiveSpeedMbps(weakest, nowMs) as number;
      const best = candidates.find((candidate) => {
        const tier = sourceQualityTier(candidate);
        if (tier > sourceQualityTier(weakest)) return false;
        const speed = getEffectiveSpeedMbps(candidate, nowMs) as number;
        if (sourceQualityTier(weakest) === 2 && tier === 0 && speed >= 5)
          return true;
        return (
          speed >= slow * SWAP_SPEED_RATIO &&
          speed - slow >= SWAP_MIN_DELTA_MBPS
        );
      });
      if (best) {
        pair = { weakest, best };
        break;
      }
    }
    if (!pair) break;
    const { weakest, best } = pair;

    nextFormal[nextFormal.findIndex((s) => s.key === weakest.key)] =
      candidateToSource(best);
    nextPool = nextPool
      .filter((c) => c.key !== best.key)
      .concat(sourceToCandidate(weakest));
    touched.add(best.key);
    touched.add(weakest.key);
    swapped.push({ out: brief(weakest, nowMs), in: brief(best, nowMs) });
  }

  return { formal: nextFormal, pool: nextPool, swapped };
}

// ---------------------------------------------------------------- 测活候选

/** 优先测 lastHeartbeatAt 最旧（从未测过的最先）的候选，最多 limit 个。 */
export function pickProbeTargets(
  pool: PoolCandidate[],
  limit = POOL_PROBE_PER_RUN,
): PoolCandidate[] {
  const at = (c: PoolCandidate) =>
    c.lastHeartbeatAt ? Date.parse(c.lastHeartbeatAt) || 0 : 0;
  return pool
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => at(a.candidate) - at(b.candidate) || a.index - b.index)
    .slice(0, limit)
    .map((item) => item.candidate);
}

function applyProbeResult(
  candidate: PoolCandidate,
  result: SourceHeartbeatProbeResult,
  nowIso: string,
  peak = false,
): void {
  candidate.lastHeartbeatAt = nowIso;
  candidate.lastHeartbeatStatus = result.valid ? 'valid' : 'invalid';
  candidate.lastHeartbeatMessage = result.message;
  candidate.lastHeartbeatLatencyMs =
    result.valid && typeof result.latencyMs === 'number'
      ? result.latencyMs
      : undefined;
  recordQualitySamples(candidate, result);
  candidate.lastHeartbeatSpeedMbps =
    result.valid && typeof result.speedMbps === 'number'
      ? result.speedMbps
      : undefined;
  if (peak) {
    candidate.lastPeakSpeedMbps = candidate.lastHeartbeatSpeedMbps;
    candidate.lastPeakAt =
      candidate.lastPeakSpeedMbps === undefined ? undefined : nowIso;
  }
  if (result.valid) {
    candidate.consecutiveValid = (candidate.consecutiveValid || 0) + 1;
    candidate.heartbeatFailCount = 0;
  } else {
    candidate.consecutiveValid = 0;
    candidate.heartbeatFailCount = (candidate.heartbeatFailCount || 0) + 1;
  }
}

// ---------------------------------------------------------------- 调度

export function isSourcePoolSyncDue(
  poolConfig: SourcePoolConfig,
  nowMs = Date.now(),
): boolean {
  if (!poolConfig.lastSyncAt) return true;
  const last = Date.parse(poolConfig.lastSyncAt);
  if (!Number.isFinite(last)) return true;
  return nowMs - last >= poolConfig.syncIntervalHours * 3600 * 1000;
}

/** 按心跳间隔判断源池这一轮是否到期（和心跳同节奏）。 */
export function isSourcePoolRunDue(
  config: AdminConfig,
  nowMs = Date.now(),
): boolean {
  const poolConfig = normalizeSourcePoolConfig(config.SourcePoolConfig);
  if (!poolConfig.enabled) return false;
  if (!poolConfig.lastRunAt) return true;
  const last = Date.parse(poolConfig.lastRunAt);
  if (!Number.isFinite(last)) return true;
  const { intervalMinutes } = normalizeSourceHeartbeatConfig(
    config.SourceHeartbeatConfig,
  );
  return nowMs - last >= intervalMinutes * 60 * 1000;
}

export interface SourcePoolRunOptions {
  probeFn?: SourceProbeFn;
  fetchFn?: SubscriptionFetch;
  concurrency?: number;
  now?: Date;
  /** 无视同步间隔，强制同步订阅 */
  forceSync?: boolean;
  /** 只同步订阅，不测活、补源、换优 */
  syncOnly?: boolean;
  /** 高峰测速：候选的测速结果额外写入 lastPeakSpeedMbps / lastPeakAt */
  peak?: boolean;
  getLatestConfig?: () => Promise<AdminConfig>;
}

export interface SourcePoolRunResult {
  config: AdminConfig;
  summary: SourcePoolSummary;
}

// 同一进程内只允许一轮持久化的源池任务同时进行
let inflightPersistedRun: Promise<SourcePoolRunResult> | null = null;

/**
 * 一轮源池任务：同步订阅 → 测活候选 → 补源 → 换优。
 * 传入 getLatestConfig 时，网络部分做完后重新读取最新配置，
 * 只改 SourcePool、SourcePoolConfig 以及被补进、被换下的 SourceConfig 条目。
 */
export function runSourcePool(
  config: AdminConfig,
  options: SourcePoolRunOptions = {},
): Promise<SourcePoolRunResult> {
  if (!options.getLatestConfig) {
    return executeSourcePool(config, options);
  }
  if (!inflightPersistedRun) {
    inflightPersistedRun = executeSourcePool(config, options).finally(() => {
      inflightPersistedRun = null;
    });
  }
  return inflightPersistedRun;
}

async function executeSourcePool(
  config: AdminConfig,
  options: SourcePoolRunOptions,
): Promise<SourcePoolRunResult> {
  const now = options.now || new Date();
  const nowIso = now.toISOString();
  const rawProbe = options.probeFn || probeVideoSource;
  // 探测前再检查一次，防止进池之后地址被改成内网
  const probeFn: SourceProbeFn = async (source, timeoutMs) =>
    isPublicHttpUrl(source.api)
      ? rawProbe(source, timeoutMs)
      : blockedProbeResult(source);
  const fetchFn: SubscriptionFetch = options.fetchFn || guardedFetch;

  const snapshotPoolConfig = normalizeSourcePoolConfig(config.SourcePoolConfig);
  const syncDue =
    options.forceSync || isSourcePoolSyncDue(snapshotPoolConfig, now.getTime());

  // 阶段一：只做网络请求，不写配置
  const fetched: FetchedSubscription[] = [];
  const syncErrors: string[] = [];
  if (syncDue) {
    for (const sub of snapshotPoolConfig.subscriptions.filter(
      (s) => s.enabled,
    )) {
      try {
        fetched.push({
          name: sub.name,
          sites: await fetchSubscription(sub, fetchFn),
        });
      } catch (error) {
        syncErrors.push(
          `${sub.name}: ${error instanceof Error ? error.message : '拉取失败'}`,
        );
      }
    }
  }

  let probeResults: SourceHeartbeatProbeResult[] = [];
  if (!options.syncOnly) {
    let working = (config.SourcePool || []).map((c) => ({ ...c }));
    if (syncDue) {
      working = applySubscriptionSync(
        working,
        config.SourceConfig || [],
        fetched,
        snapshotPoolConfig.subscriptions.map((s) => s.name),
      ).pool;
    }
    const timeoutMs = normalizeSourceHeartbeatConfig(
      config.SourceHeartbeatConfig,
    ).timeoutMs;
    await runWithConcurrency(
      pickProbeTargets(working),
      options.concurrency || HEARTBEAT_CONCURRENCY,
      async (candidate) => {
        probeResults.push(await probeFn(candidate, timeoutMs));
      },
    );
    probeResults = probeResults.filter((r) => !r.skipped);
  }

  // 阶段二：在最新配置上重放同步并写回结果
  const target = options.getLatestConfig
    ? await options.getLatestConfig()
    : config;
  const poolConfig = normalizeSourcePoolConfig(target.SourcePoolConfig);
  let formal = Array.isArray(target.SourceConfig) ? target.SourceConfig : [];
  let pool = Array.isArray(target.SourcePool) ? target.SourcePool : [];

  let syncAdded = 0;
  let syncRemoved = 0;
  if (syncDue) {
    const synced = applySubscriptionSync(
      pool,
      formal,
      fetched,
      poolConfig.subscriptions.map((s) => s.name),
    );
    pool = synced.pool;
    syncAdded = synced.added;
    syncRemoved = synced.removed;
    if (syncErrors.length === 0) poolConfig.lastSyncAt = nowIso;
  }

  const byKey = new Map(pool.map((c) => [c.key, c]));
  for (const result of probeResults) {
    const candidate = byKey.get(result.key);
    if (candidate) applyProbeResult(candidate, result, nowIso, options.peak);
  }

  const prunedKeys = pool
    .filter((c) => (c.heartbeatFailCount || 0) >= PRUNE_AFTER_FAILURES)
    .map((c) => c.key);
  if (prunedKeys.length > 0) {
    pool = pool.filter((c) => !prunedKeys.includes(c.key));
  }

  let promoted: SourcePoolSummary['promoted'] = [];
  let swapped: SourcePoolSummary['swapped'] = [];
  if (!options.syncOnly) {
    const filled = fillFromPool(formal, pool, poolConfig.targetActive);
    formal = filled.formal;
    pool = filled.pool;
    promoted = filled.promoted;
    const swap = swapWithPool(
      formal,
      pool,
      new Set(promoted.map((p) => p.key)),
      now.getTime(),
    );
    formal = swap.formal;
    pool = swap.pool;
    swapped = swap.swapped;
  }

  const summary: SourcePoolSummary = {
    synced: Boolean(syncDue),
    syncAdded,
    syncRemoved,
    syncErrors,
    probed: probeResults.length,
    probedValid: probeResults.filter((r) => r.valid).length,
    prunedKeys,
    poolSize: pool.length,
    activeValidCount: countActiveValidSources(formal),
    promoted,
    swapped,
  };

  target.SourceConfig = formal;
  target.SourcePool = pool;
  target.SourcePoolConfig = options.syncOnly
    ? poolConfig
    : { ...poolConfig, lastRunAt: nowIso, lastSummary: summary };

  return { config: target, summary };
}

// ---------------------------------------------------------------- 手动操作

type ActionResult = { ok: true } | { ok: false; error: string };

/** 手动把候选提为正式源（不要求测活达标，但仍拒绝内网地址和重复）。 */
export function promoteCandidate(
  config: AdminConfig,
  key: string,
): ActionResult {
  const pool = config.SourcePool || [];
  const candidate = pool.find((c) => c.key === key);
  if (!candidate) return { ok: false, error: '候选源不存在' };
  if (!isPublicHttpUrl(candidate.api)) {
    return { ok: false, error: '候选源地址指向内网，已拒绝' };
  }
  if (collidesWithSources(candidate, config.SourceConfig)) {
    return { ok: false, error: '正式源中已有相同 key 或 API 的源' };
  }
  config.SourceConfig.push(candidateToSource(candidate));
  config.SourcePool = pool.filter((c) => c.key !== key);
  return { ok: true };
}

export function removeCandidate(
  config: AdminConfig,
  key: string,
): ActionResult {
  const pool = config.SourcePool || [];
  if (!pool.some((c) => c.key === key)) {
    return { ok: false, error: '候选源不存在' };
  }
  config.SourcePool = pool.filter((c) => c.key !== key);
  return { ok: true };
}

export function setSourcePinned(
  config: AdminConfig,
  key: string,
  pinned: boolean,
): ActionResult {
  const source = config.SourceConfig.find((s) => s.key === key);
  if (!source) return { ok: false, error: '源不存在' };
  source.pinned = pinned;
  return { ok: true };
}
