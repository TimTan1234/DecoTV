import type {
  AdminConfig,
  PoolCandidate,
  SourcePoolConfig,
  SourcePoolSubscription,
  SourcePoolSummary,
} from './admin.types';
import { fetchPublicHttp } from './public-http';
import { isLocalHttpFailure } from './public-http-queue';
import {
  countActiveValidSources,
  getEffectiveSpeedMbps,
  HEARTBEAT_CONCURRENCY,
  normalizeSourceHeartbeatConfig,
  normalizeSourcePoolConfig,
  rankSourcesByQuality,
  recordPlaybackEvidence,
  recordQualitySamples,
  runWithConcurrency,
  type SourceHeartbeatProbeResult,
  type SourceProbeFn,
  sourceQualityTier,
  type VideoSourceEntry,
} from './source-heartbeat';
import { createServerSourceProbe } from './source-heartbeat-server';
import {
  allocateCandidates,
  endpointId,
  poolEvictionKey,
  reconcileSources,
  sourceEnabled,
  sourceInventoryChanges,
  sourcesFor,
  stableId,
  subscriptionIdentity,
} from './source-pool-model';
import { recentEvidence, SOURCE_POOL_POLICY } from './source-pool-policy';
import { qualityEvidence } from './source-pool-quality';
import { enqueueSourceTask } from './source-task-queue';
import { tvboxAdmissionCurrent } from './tvbox/playback-evidence';
import { BLOCKED_URL_MESSAGE, isPublicHttpUrl } from './url-guard';
import { yellowWords } from './yellow';

export const POOL_MAX_SIZE = SOURCE_POOL_POLICY.maxCandidates;
export const POOL_PROBE_PER_RUN = 60;
export const MIN_CONSECUTIVE_VALID = 2;
export const SWAP_SPEED_RATIO = 1.3;
export const SWAP_MIN_DELTA_MBPS = 1;
export const MAX_SWAPS_PER_RUN = 2;
/** 候选连续失败多少次后从池里移除（demoted 也适用） */
export const PRUNE_AFTER_FAILURES = 6;
export const SKIPPED_PROBE_RETRY_MS = 5 * 60 * 1000;
const SUBSCRIPTION_TIMEOUT_MS = 15000;
const SUBSCRIPTION_MAX_CHARS = 5 * 1024 * 1024;
const SUBSCRIPTION_CONCURRENCY = 3;
const SUBSCRIPTION_MIN_RETAINED_FRACTION = 0.5;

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

/** Reject TVBox roots before a legacy whole-site subscription can write them. */
export function assertDecotvConfig(decoded: string): void {
  const root = JSON.parse(decoded);
  if (
    !root ||
    typeof root !== 'object' ||
    Array.isArray(root) ||
    Object.hasOwn(root, 'sites') ||
    Object.hasOwn(root, 'urls')
  )
    throw new Error('不是 DecoTV 整站配置，请在影视源管理使用 TVBox 订阅入口');
}

/** 解析订阅内容：JSON（{ api_site: {...} }）或 base58 编码的同结构文本。 */
export async function parseSubscriptionSites(
  content: string,
  allowEmpty = false,
): Promise<SubscriptionSite[]> {
  const text = content.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = JSON.parse(await decodeBase58Config(text));
  }

  const apiSite = (parsed as { api_site?: unknown } | null)?.api_site;
  if (!apiSite || typeof apiSite !== 'object' || Array.isArray(apiSite)) {
    throw new Error('订阅缺少有效的 api_site');
  }

  const entries = Object.entries(apiSite as Record<string, unknown>);
  const sites = entries.flatMap(([key, site]) => {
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
  });
  if (sites.length === 0 && !(allowEmpty && entries.length === 0))
    throw new Error('订阅没有有效的源条目');
  return sites;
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
  return poolEvictionKey(api);
}

export function collidesWithSources(
  candidate: Pick<
    PoolCandidate,
    'key' | 'api' | 'tvboxManaged' | 'tvboxBinding'
  >,
  sources: Pick<VideoSourceEntry, 'key' | 'api'>[],
): boolean {
  const api = normalizeApiUrl(candidate.api);
  return sources.some(
    (s) =>
      s.key === candidate.key ||
      (candidate.tvboxManaged || candidate.tvboxBinding
        ? endpointId(s.api, true) === endpointId(candidate.api, true)
        : normalizeApiUrl(s.api) === api),
  );
}

type SubscriptionFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface FetchedSubscription {
  name: string;
  subscriptionId?: string;
  sites: SubscriptionSite[];
}

/** Legacy pure-function adapter. Persisted tasks use subscription IDs and retain the waiting queue. */
export function applySubscriptionSync(
  pool: PoolCandidate[],
  formal: VideoSourceEntry[],
  fetched: FetchedSubscription[],
  subscriptions: string[] | SourcePoolSubscription[],
): {
  pool: PoolCandidate[];
  waiting: PoolCandidate[];
  added: number;
  removed: number;
} {
  const subs = subscriptions.map((s, i) =>
    subscriptionIdentity(
      typeof s === 'string'
        ? {
            name: s,
            url: `https://legacy.invalid/${encodeURIComponent(s)}`,
            enabled: true,
          }
        : s,
      i,
    ),
  );
  const cfg = normalizeSourcePoolConfig({ subscriptions: subs });
  const synced = reconcileSources(
    pool,
    formal,
    cfg,
    fetched.flatMap((f) => {
      const matches = subs.filter((s) =>
        f.subscriptionId
          ? s.subscriptionId === f.subscriptionId
          : s.name === f.name,
      );
      return matches.length === 1
        ? [
            {
              subscriptionId: matches[0].subscriptionId || '',
              sites: f.sites.map((site) => {
                // The legacy adapter keeps its historical formal-source duplicate matching.
                const existing = formal.find(
                  (source) =>
                    normalizeApiUrl(source.api) === normalizeApiUrl(site.api),
                );
                return existing ? { ...site, api: existing.api } : site;
              }),
            },
          ]
        : [];
    }),
    Date.now(),
    isAcceptableSite,
  );
  const allocated = allocateCandidates(synced.pool, cfg, Date.now());
  return {
    ...allocated,
    added: synced.pool.filter((c) => !pool.some((old) => old.api === c.api))
      .length,
    removed: pool.filter((c) => !synced.pool.some((n) => n.api === c.api))
      .length,
  };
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
  return parseSubscriptionSites(text, true);
}

// ---------------------------------------------------------------- 补源 / 换优

/** 可补进正式源：最近一次有效，且连续有效 >= MIN_CONSECUTIVE_VALID 次，地址仍是公网。 */
export function isUsableCandidate(
  candidate: PoolCandidate,
  nowMs = Date.now(),
): boolean {
  return (
    !candidate.disabled &&
    (!candidate.tvboxManaged || tvboxAdmissionCurrent(candidate, nowMs)) &&
    (!candidate.legacyUnresolved ||
      candidate.demoted ||
      candidate.origin === DEMOTED_ORIGIN) &&
    !(Date.parse(candidate.swapCooldownUntil || '') > nowMs) &&
    candidate.playbackStatus === 'passed' &&
    recentEvidence(candidate.lastPlaybackAt, nowMs) &&
    candidate.lastHeartbeatStatus === 'valid' &&
    (candidate.consecutiveValid || 0) >= MIN_CONSECUTIVE_VALID &&
    isPublicHttpUrl(candidate.api)
  );
}

function candidateToSource(candidate: PoolCandidate): VideoSourceEntry {
  const source: Partial<PoolCandidate> = { ...candidate };
  delete source.origin;
  delete source.consecutiveValid;
  delete source.subscriptionSuspended;
  return {
    ...(source as VideoSourceEntry),
    disabled: false,
    disabledByHeartbeat: false,
    addedByPool: true,
    subscriptionManaged: Boolean(candidate.sources?.length),
  };
}

function sourceToCandidate(source: VideoSourceEntry): PoolCandidate {
  const candidate: PoolCandidate = {
    ...source,
    disabled: false,
    disabledByHeartbeat: false,
    origin: DEMOTED_ORIGIN,
    demoted: true,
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

function explainSwap(
  candidate: PoolCandidate,
  formal: VideoSourceEntry[],
  nowMs: number,
) {
  const evidence = qualityEvidence(candidate, nowMs);
  if (evidence.samples < SOURCE_POOL_POLICY.minSwapSamples)
    return 'swap_insufficient_samples';
  if (evidence.successRate < SOURCE_POOL_POLICY.minSuccessRate)
    return 'swap_success_rate_below_threshold';
  const replaceable = formal.filter(
    (s) =>
      !s.pinned &&
      !s.disabled &&
      s.from !== 'config' &&
      s.lastHeartbeatStatus === 'valid' &&
      !(Date.parse(s.swapCooldownUntil || '') > nowMs),
  );
  if (!replaceable.length) return 'formal_members_protected_or_unverified';
  const sampled = replaceable.filter(
    (s) =>
      qualityEvidence(s, nowMs).samples >= SOURCE_POOL_POLICY.minSwapSamples,
  );
  if (!sampled.length) return 'formal_swap_samples_insufficient';
  const reliable = sampled.filter(
    (s) => qualityEvidence(s, nowMs).successRate <= evidence.successRate,
  );
  if (!reliable.length) return 'success_rate_below_formal';
  const sameQuality = reliable.filter(
    (s) => sourceQualityTier(candidate) <= sourceQualityTier(s),
  );
  if (!sameQuality.length) return 'quality_downgrade_protected';
  const speed = getEffectiveSpeedMbps(candidate, nowMs);
  if (
    speed === undefined ||
    !sameQuality.some((s) => {
      const slow = getEffectiveSpeedMbps(s, nowMs);
      return (
        slow !== undefined &&
        ((sourceQualityTier(s) === 2 &&
          sourceQualityTier(candidate) === 0 &&
          speed >= 5) ||
          (speed >= slow * SWAP_SPEED_RATIO &&
            speed - slow >= SWAP_MIN_DELTA_MBPS))
      );
    })
  )
    return 'swap_speed_threshold_not_met';
  return 'swap_budget_or_target_limit';
}

function rankPoolCandidates(
  candidates: PoolCandidate[],
  nowMs = Date.now(),
): PoolCandidate[] {
  return rankSourcesByQuality(candidates, nowMs).sort((a, b) => {
    const tier = sourceQualityTier(a) - sourceQualityTier(b);
    if (tier) return tier;
    const x = qualityEvidence(a, nowMs),
      y = qualityEvidence(b, nowMs);
    if (
      x.samples >= SOURCE_POOL_POLICY.minSwapSamples &&
      y.samples >= SOURCE_POOL_POLICY.minSwapSamples
    )
      return (
        y.successRate - x.successRate ||
        (x.speedDeviation || 0) - (y.speedDeviation || 0)
      );
    return 0;
  });
}

/** 有效源数低于目标数时，从候选池按质量挑最好的补进正式源（纯函数）。 */
export function fillFromPool(
  formal: VideoSourceEntry[],
  pool: PoolCandidate[],
  targetActive: number,
  nowMs = Date.now(),
): {
  formal: VideoSourceEntry[];
  pool: PoolCandidate[];
  promoted: SourcePoolSummary['promoted'];
} {
  // Unknown sources reserve only their own slots, for one bounded verification window.
  const pending = formal.filter(
    (s) =>
      !s.disabled &&
      s.lastHeartbeatStatus !== 'invalid' &&
      !recentEvidence(s.lastPlaybackAt, nowMs) &&
      (!s.verificationStartedAt ||
        nowMs - Date.parse(s.verificationStartedAt) <
          SOURCE_POOL_POLICY.evidenceMs),
  );
  const need =
    targetActive - countActiveValidSources(formal, nowMs) - pending.length;
  if (need <= 0) return { formal, pool, promoted: [] };
  // Protected/user sources form a fixed baseline. Only failed automatic members can be recycled.
  const recyclable = formal.filter(
    (s) =>
      s.addedByPool &&
      !s.pinned &&
      s.from !== 'config' &&
      (!s.disabled || s.disabledByHeartbeat) &&
      s.lastHeartbeatStatus === 'invalid',
  );
  const cap =
    Math.max(
      targetActive,
      formal.filter(
        (s) =>
          !s.addedByPool ||
          s.pinned ||
          s.from === 'config' ||
          (s.disabled && !s.disabledByHeartbeat),
      ).length,
    ) + targetActive;
  const room = Math.max(0, cap - formal.length) + recyclable.length;
  const recyclableKeys = new Set(recyclable.map((s) => s.key));
  const occupiedGroups = new Set(
    formal
      .filter((s) => !recyclableKeys.has(s.key))
      .flatMap((s) => s.conflictGroups || []),
  );
  const seenApis = new Set<string>();
  const picks = rankPoolCandidates(
    pool.filter(
      (c) => isUsableCandidate(c, nowMs) && !collidesWithSources(c, formal),
    ),
    nowMs,
  )
    .filter((c) => {
      if (
        c.conflictGroups?.some((g) => occupiedGroups.has(g)) ||
        seenApis.has(poolEvictionKey(c.api, c.tvboxBinding || c.tvboxManaged))
      )
        return false;
      for (const g of c.conflictGroups || []) occupiedGroups.add(g);
      seenApis.add(poolEvictionKey(c.api, c.tvboxBinding || c.tvboxManaged));
      return true;
    })
    .slice(0, Math.min(need, SOURCE_POOL_POLICY.maxPromotions, room));
  const picked = new Set(picks.map((c) => c.key));
  const groupRetired = recyclable.filter((s) =>
    picks.some((c) =>
      s.conflictGroups?.some((g) => c.conflictGroups?.includes(g)),
    ),
  );
  const retired = [
    ...groupRetired,
    ...recyclable
      .filter((s) => !groupRetired.includes(s))
      .slice(
        0,
        Math.max(0, formal.length + picks.length - groupRetired.length - cap),
      ),
  ];
  const retiredKeys = new Set(retired.map((s) => s.key));
  return {
    formal: [
      ...formal.filter((s) => !retiredKeys.has(s.key)),
      ...picks.map(candidateToSource),
    ],
    pool: [
      ...pool.filter((c) => !picked.has(c.key)),
      ...retired.map(sourceToCandidate),
    ],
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
    const candidates = rankPoolCandidates(
      nextPool.filter(
        (c) =>
          isUsableCandidate(c, nowMs) &&
          getEffectiveSpeedMbps(c, nowMs) !== undefined &&
          !collidesWithSources(c, nextFormal),
      ),
      nowMs,
    );
    let pair: { weakest: VideoSourceEntry; best: PoolCandidate } | undefined;
    for (const weakest of replaceable) {
      const slow = getEffectiveSpeedMbps(weakest, nowMs) as number;
      const best = candidates.find((candidate) => {
        if (
          nextFormal.some(
            (s) =>
              s.key !== weakest.key &&
              s.conflictGroups?.some((g) =>
                candidate.conflictGroups?.includes(g),
              ),
          )
        )
          return false;
        const stats = (s: VideoSourceEntry) => {
          const samples = s.playbackHistory || [];
          return {
            count: samples.length,
            rate: samples.filter((x) => x.passed).length / samples.length,
          };
        };
        const a = stats(candidate),
          b = stats(weakest);
        if (
          a.count < SOURCE_POOL_POLICY.minSwapSamples ||
          b.count < SOURCE_POOL_POLICY.minSwapSamples ||
          a.rate < SOURCE_POOL_POLICY.minSuccessRate ||
          a.rate < b.rate ||
          Date.parse(candidate.swapCooldownUntil || '') > nowMs ||
          Date.parse(weakest.swapCooldownUntil || '') > nowMs
        )
          return false;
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

    const cooldown = new Date(
      nowMs + SOURCE_POOL_POLICY.swapCooldownMs,
    ).toISOString();
    best.swapCooldownUntil = cooldown;
    weakest.swapCooldownUntil = cooldown;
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
  nowMs = Date.now(),
  evictions: SourcePoolConfig['evictions'] = {},
): PoolCandidate[] {
  const at = (c: PoolCandidate) =>
    Date.parse(c.lastProbeAttemptAt || c.lastHeartbeatAt || '') || 0;
  return pool
    .filter((c) => {
      const record =
        evictions[poolEvictionKey(c.api, c.tvboxBinding || c.tvboxManaged)];
      return (
        !c.disabled &&
        (!record || (!record.ignored && Date.parse(record.retryAt) <= nowMs))
      );
    })
    .filter(
      (candidate) =>
        !candidate.nextProbeAt ||
        (Date.parse(candidate.nextProbeAt) || 0) <= nowMs,
    )
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => at(a.candidate) - at(b.candidate) || a.index - b.index)
    .slice(0, limit)
    .map((item) => item.candidate);
}

function candidateEnabled(
  candidate: PoolCandidate,
  config: SourcePoolConfig,
): boolean {
  return sourceEnabled(candidate, config);
}

function applyProbeResult(
  candidate: PoolCandidate,
  result: SourceHeartbeatProbeResult,
  nowIso: string,
  peak = false,
): void {
  const previousPlaybackAt = candidate.lastPlaybackAt;
  recordPlaybackEvidence(candidate, result, nowIso, peak);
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
    candidate.consecutiveValid =
      candidate.playbackStatus === 'passed'
        ? (recentEvidence(previousPlaybackAt, Date.parse(nowIso))
            ? candidate.consecutiveValid || 0
            : 0) + 1
        : 0;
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
  return poolConfig.subscriptions.some(
    (sub) =>
      sub.format !== 'tvbox' &&
      sub.enabled &&
      (!sub.lastAttemptAt || (Date.parse(sub.nextRetryAt || '') || 0) <= nowMs),
  );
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
  subscriptionId?: string;
  scheduled?: boolean;
  /** 只同步订阅，不测活、补源、换优 */
  syncOnly?: boolean;
  /** 高峰测速：候选的测速结果额外写入 lastPeakSpeedMbps / lastPeakAt */
  peak?: boolean;
  getLatestConfig?: () => Promise<AdminConfig>;
  persistConfig?: (config: AdminConfig) => Promise<unknown>;
}

export interface SourcePoolRunResult {
  config: AdminConfig;
  summary: SourcePoolSummary;
}

// Queue distinct task semantics, including the verified commit. Failed tasks release the queue.

export function runSourcePool(
  config: AdminConfig,
  options: SourcePoolRunOptions = {},
): Promise<SourcePoolRunResult> {
  if (!options.getLatestConfig) return executeSourcePool(config, options);
  const getLatestConfig = options.getLatestConfig;
  return enqueueSourceTask(async () => {
    const latest = await getLatestConfig();
    const at = options.now?.getTime() ?? Date.now();
    const due = isSourcePoolRunDue(latest, at);
    if (
      options.scheduled &&
      !options.peak &&
      (!normalizeSourcePoolConfig(latest.SourcePoolConfig).enabled ||
        (!due &&
          !isSourcePoolSyncDue(
            normalizeSourcePoolConfig(latest.SourcePoolConfig),
            at,
          )))
    )
      return {
        config: latest,
        summary: {
          synced: false,
          syncAdded: 0,
          syncRemoved: 0,
          syncErrors: [],
          probed: 0,
          probedValid: 0,
          prunedKeys: [],
          poolSize: latest.SourcePool?.length || 0,
          activeValidCount: countActiveValidSources(
            latest.SourceConfig || [],
            at,
          ),
          promoted: [],
          swapped: [],
        },
      };
    const result = await executeSourcePool(latest, {
      ...options,
      syncOnly:
        options.syncOnly || (options.scheduled && !options.peak && !due),
    });
    if (options.persistConfig) await options.persistConfig(result.config);
    return result;
  });
}

async function executeSourcePool(
  config: AdminConfig,
  options: SourcePoolRunOptions,
): Promise<SourcePoolRunResult> {
  const wallStartMs = Date.now();
  const now = options.now || new Date();
  const nowIso = now.toISOString();
  const rawProbe = options.probeFn || createServerSourceProbe(false);
  // 探测前再检查一次，防止进池之后地址被改成内网
  const probeFn: SourceProbeFn = async (source, timeoutMs) =>
    isPublicHttpUrl(source.api)
      ? rawProbe(source, timeoutMs)
      : blockedProbeResult(source);
  const fetchFn: SubscriptionFetch =
    options.fetchFn ||
    ((url, init) =>
      fetchPublicHttp(url, {
        lane: 'subscription',
        signal: init?.signal ?? undefined,
        timeoutMs: SUBSCRIPTION_TIMEOUT_MS,
        maxBytes: SUBSCRIPTION_MAX_CHARS,
      }));

  const snapshotPoolConfig = normalizeSourcePoolConfig(config.SourcePoolConfig);
  const syncDue =
    options.forceSync || isSourcePoolSyncDue(snapshotPoolConfig, now.getTime());

  // 阶段一：只做网络请求，不写配置
  const fetched: FetchedSubscription[] = [];
  const syncErrors: string[] = [];
  const attempts: {
    sub: SourcePoolSubscription;
    sites?: SubscriptionSite[];
    error?: string;
    suspicious?: SubscriptionSite[];
    localSkip?: boolean;
  }[] = [];
  if (syncDue) {
    const subscriptions = snapshotPoolConfig.subscriptions.filter(
      (s) =>
        s.format !== 'tvbox' &&
        s.enabled &&
        (!options.subscriptionId ||
          s.subscriptionId === options.subscriptionId) &&
        (options.forceSync ||
          !s.lastAttemptAt ||
          (Date.parse(s.nextRetryAt || '') || 0) <= now.getTime()),
    );
    const results: typeof attempts = new Array(subscriptions.length);
    await runWithConcurrency(
      subscriptions.map((sub, index) => ({ sub, index })),
      SUBSCRIPTION_CONCURRENCY,
      async ({ sub, index }) => {
        try {
          const sites = await fetchSubscription(sub, fetchFn);
          if (
            sites.length === 0 ||
            (sub.lastValidCount &&
              sites.length <
                sub.lastValidCount * SUBSCRIPTION_MIN_RETAINED_FRACTION)
          ) {
            results[index] = {
              sub,
              error: '订阅条目数异常下降',
              suspicious: sites,
            };
          } else results[index] = { sub, sites };
        } catch (error) {
          const message =
            error instanceof Error && /^HTTP \d+$/.test(error.message)
              ? error.message
              : '订阅拉取或解析失败';
          results[index] = {
            sub,
            error: message,
            localSkip: isLocalHttpFailure(error),
          };
        }
      },
    );
    attempts.push(...results);
    for (const attempt of attempts) {
      if (attempt.sites)
        fetched.push({
          name: attempt.sub.name,
          subscriptionId: attempt.sub.subscriptionId,
          sites: attempt.sites,
        });
      else syncErrors.push(`${attempt.sub.name}: ${attempt.error}`);
    }
  }

  let probeResults: {
    result: SourceHeartbeatProbeResult;
    api: string;
    version?: number;
    sources?: string;
  }[] = [];
  if (!options.syncOnly) {
    let working = (config.SourcePool || []).map((c) => ({ ...c }));
    if (syncDue) {
      working = reconcileSources(
        [...working, ...(snapshotPoolConfig.waiting || [])],
        config.SourceConfig || [],
        snapshotPoolConfig,
        fetched.map((f) => ({
          subscriptionId: f.subscriptionId || '',
          sites: f.sites,
        })),
        now.getTime(),
        isAcceptableSite,
      ).pool;
      working = allocateCandidates(
        working,
        snapshotPoolConfig,
        now.getTime(),
      ).pool;
    }
    const timeoutMs = normalizeSourceHeartbeatConfig(
      config.SourceHeartbeatConfig,
    ).timeoutMs;
    await runWithConcurrency(
      pickProbeTargets(
        working.filter((c) => candidateEnabled(c, snapshotPoolConfig)),
        POOL_PROBE_PER_RUN,
        now.getTime(),
        snapshotPoolConfig.evictions,
      ),
      options.concurrency || HEARTBEAT_CONCURRENCY,
      async (candidate) => {
        probeResults.push({
          result: await probeFn(candidate, timeoutMs),
          api: candidate.api,
          version: candidate.endpointRevision || 1,
          sources: JSON.stringify(candidate.sources),
        });
      },
    );
  }

  // 阶段二：在最新配置上重放同步并写回结果
  const target = options.getLatestConfig
    ? await options.getLatestConfig()
    : config;
  const poolConfig = normalizeSourcePoolConfig(target.SourcePoolConfig);
  let formal = Array.isArray(target.SourceConfig) ? target.SourceConfig : [];
  let pool = Array.isArray(target.SourcePool) ? target.SourcePool : [];

  let syncChanges = {
    syncAdded: 0,
    syncRemoved: 0,
    syncBindingsAdded: 0,
    syncBindingsRemoved: 0,
  };
  const initialActive = new Set(
    pool.map((c) => endpointId(c.api, c.tvboxBinding || c.tvboxManaged)),
  );
  const initialWaiting = new Map(
    (poolConfig.waiting || []).map((c) => [
      endpointId(c.api, c.tvboxBinding || c.tvboxManaged),
      c.capacityState,
    ]),
  );
  const trackedIds = new Set(
    [...pool, ...(poolConfig.waiting || []), ...formal].map((c) =>
      endpointId(c.api, c.tvboxBinding || c.tvboxManaged),
    ),
  );
  // Past eviction penalties may coexist with an active endpoint. They are not
  // a second live source mapping and must not hide a later unbinding/removal.
  const cooled = Object.values(poolConfig.evictions || {}).flatMap((r) =>
    r.candidate &&
    !trackedIds.has(
      endpointId(
        r.candidate.api,
        r.candidate.tvboxBinding || r.candidate.tvboxManaged,
      ),
    )
      ? [r.candidate]
      : [],
  );
  const inventoryBefore = [
    ...pool,
    ...(poolConfig.waiting || []),
    ...formal,
    ...cooled,
  ];
  const recoveredCooling = new Set<string>();
  if (syncDue) {
    for (const attempt of attempts) {
      const latest = poolConfig.subscriptions.find(
        (sub) =>
          sub.enabled &&
          sub.subscriptionId === attempt.sub.subscriptionId &&
          sub.revision === attempt.sub.revision &&
          sub.url === attempt.sub.url,
      );
      if (!latest || attempt.localSkip) continue;
      latest.lastAttemptAt = nowIso;
      if (attempt.sites) {
        latest.lastValidCount = attempt.sites.length;
        latest.lastListing = attempt.sites.filter(isAcceptableSite);
        delete latest.pendingSnapshot;
        latest.lastSuccessAt = nowIso;
        latest.failureCount = 0;
        latest.nextRetryAt = new Date(
          now.getTime() + poolConfig.syncIntervalHours * 3600_000,
        ).toISOString();
        delete latest.lastError;
      } else {
        if (attempt.suspicious)
          latest.pendingSnapshot = {
            id: stableId(
              `${latest.revision}:${nowIso}:${JSON.stringify(attempt.suspicious)}`,
            ),
            at: nowIso,
            sites: attempt.suspicious.filter(isAcceptableSite),
          };
        latest.failureCount = (latest.failureCount || 0) + 1;
        latest.lastError = attempt.error;
        latest.nextRetryAt = new Date(
          now.getTime() +
            SOURCE_POOL_POLICY.retryMs[Math.min(latest.failureCount - 1, 3)],
        ).toISOString();
      }
    }
    // 网络请求期间订阅可能已被管理员修改；旧响应不能应用到新配置。
    const currentFetched = fetched.filter((item) => {
      const before = snapshotPoolConfig.subscriptions.find(
        (sub) => sub.subscriptionId === item.subscriptionId && sub.enabled,
      );
      return (
        before &&
        poolConfig.subscriptions.some(
          (sub) =>
            sub.subscriptionId === before.subscriptionId &&
            sub.revision === before.revision &&
            sub.url === before.url &&
            sub.enabled,
        )
      );
    });
    const synced = reconcileSources(
      [...pool, ...(poolConfig.waiting || [])],
      formal,
      poolConfig,
      currentFetched.map((f) => ({
        subscriptionId: f.subscriptionId || '',
        sites: f.sites,
      })),
      now.getTime(),
      isAcceptableSite,
    );
    pool = synced.pool;
    formal = synced.formal;
    syncChanges = sourceInventoryChanges(inventoryBefore, [
      ...pool,
      ...formal,
      ...cooled.filter(
        (c) =>
          ![...pool, ...formal].some(
            (s) =>
              endpointId(s.api, c.tvboxBinding || c.tvboxManaged) ===
              endpointId(c.api, c.tvboxBinding || c.tvboxManaged),
          ),
      ),
    ]);
    poolConfig.waiting = [];
    if (syncErrors.length === 0 && currentFetched.length === fetched.length)
      poolConfig.lastSyncAt = nowIso;
  }

  const evictions = poolConfig.evictions || {};
  for (const candidate of pool) {
    const record =
      evictions[
        poolEvictionKey(
          candidate.api,
          candidate.tvboxBinding || candidate.tvboxManaged,
        )
      ];
    if (record && !record.candidate) record.candidate = { ...candidate };
  }
  const recoveryConfig = {
    ...poolConfig,
    subscriptions: poolConfig.subscriptions.map((s) => ({ ...s })),
  };
  for (const record of Object.values(evictions)) {
    if (!record.at) record.at = nowIso;
    if (!record.reason) record.reason = 'legacy_eviction';
    const saved = record.candidate
      ? reconcileSources(
          [record.candidate],
          [],
          recoveryConfig,
          [],
          now.getTime(),
        ).pool[0]
      : undefined;
    if (saved) record.candidate = saved;
    if (
      saved &&
      !record.ignored &&
      Date.parse(record.retryAt) <= now.getTime() &&
      sourceEnabled(saved, poolConfig, true) &&
      !collidesWithSources(saved, [
        ...formal,
        ...pool,
        ...(poolConfig.waiting || []),
      ])
    ) {
      recoveredCooling.add(
        endpointId(saved.api, saved.tvboxBinding || saved.tvboxManaged),
      );
      pool = [
        ...pool,
        {
          ...saved,
          consecutiveValid: 0,
          heartbeatFailCount: 0,
          playbackStatus: 'unverified',
        },
      ];
    }
  }
  pool = pool.filter((c) => {
    const record =
      evictions[poolEvictionKey(c.api, c.tvboxBinding || c.tvboxManaged)];
    if (!record) return true;
    if (record.ignored || Date.parse(record.retryAt) > now.getTime())
      return false;
    if ((c.heartbeatFailCount || 0) >= PRUNE_AFTER_FAILURES) {
      c.consecutiveValid = 0;
      c.heartbeatFailCount = 0;
      c.playbackStatus = 'unverified';
    }
    return true;
  });
  const admitted = allocateCandidates(
    [...pool, ...(poolConfig.waiting || [])],
    poolConfig,
    now.getTime(),
  );
  pool = admitted.pool;
  poolConfig.waiting = admitted.waiting;
  let discarded = 0;
  const byKey = new Map(pool.map((c) => [c.key, c]));
  for (const { result, api, version, sources } of probeResults) {
    const candidate = byKey.get(result.key);
    if (
      candidate &&
      candidate.api === api &&
      candidate.endpointRevision === version &&
      JSON.stringify(candidate.sources) === sources &&
      !candidate.disabled &&
      candidateEnabled(candidate, poolConfig) &&
      !(Date.parse(candidate.lastHeartbeatAt || '') > now.getTime())
    ) {
      candidate.lastProbeAttemptAt = nowIso;
      if (result.skipped) {
        candidate.nextProbeAt = new Date(
          now.getTime() + SKIPPED_PROBE_RETRY_MS,
        ).toISOString();
      } else {
        delete candidate.nextProbeAt;
        applyProbeResult(candidate, result, nowIso, options.peak);
        if (candidate.playbackStatus === 'unverified')
          candidate.nextProbeAt = new Date(
            now.getTime() + SOURCE_POOL_POLICY.evidenceMs,
          ).toISOString();
        if ((candidate.consecutiveValid || 0) >= 3)
          delete evictions[
            poolEvictionKey(
              candidate.api,
              candidate.tvboxBinding || candidate.tvboxManaged,
            )
          ];
      }
    } else discarded += 1;
  }

  const deferredProbes = new Set(
    probeResults
      .filter(({ result }) => result.skipped)
      .map(({ result }) => result.key),
  );
  const prunedKeys = options.syncOnly
    ? []
    : pool
        .filter(
          (c) =>
            !deferredProbes.has(c.key) &&
            (c.heartbeatFailCount || 0) >= PRUNE_AFTER_FAILURES,
        )
        .map((c) => c.key);
  if (prunedKeys.length > 0) {
    for (const candidate of pool.filter((c) => prunedKeys.includes(c.key))) {
      const id = poolEvictionKey(
        candidate.api,
        candidate.tvboxBinding || candidate.tvboxManaged,
      );
      const count = (evictions[id]?.count || 0) + 1;
      evictions[id] = {
        candidate: { ...candidate },
        at: nowIso,
        reason: 'consecutive_failures',
        count,
        retryAt: new Date(
          now.getTime() + SOURCE_POOL_POLICY.evictionMs[Math.min(count - 1, 3)],
        ).toISOString(),
      };
    }
    pool = pool.filter((c) => !prunedKeys.includes(c.key));
  }

  formal = formal.map((s) =>
    recentEvidence(s.lastPlaybackAt, now.getTime())
      ? { ...s, verificationStartedAt: undefined }
      : !s.verificationStartedAt
        ? { ...s, verificationStartedAt: nowIso }
        : s,
  );
  let promoted: SourcePoolSummary['promoted'] = [];
  let swapped: SourcePoolSummary['swapped'] = [];
  let suggestedPromoted: SourcePoolSummary['promoted'] = [];
  let suggestedSwapped: SourcePoolSummary['swapped'] = [];
  const originalFormal = formal;
  const originalPool = pool;
  const heartbeatEnabled = normalizeSourceHeartbeatConfig(
    target.SourceHeartbeatConfig,
  ).enabled;
  const enabledFormal = formal.filter(
    (s) => !s.disabled && !s.subscriptionSuspended,
  );
  const allStale =
    enabledFormal.length > 0 &&
    countActiveValidSources(formal, now.getTime()) === 0 &&
    enabledFormal.some(
      (s) =>
        s.lastHeartbeatStatus !== 'invalid' ||
        !recentEvidence(s.lastHeartbeatAt, now.getTime()),
    );
  if (!options.syncOnly && heartbeatEnabled && !allStale) {
    formal = formal.map((s) => ({ ...s }));
    pool = pool.map((s) => ({ ...s }));
    const filled = fillFromPool(
      formal,
      pool.filter((c) => candidateEnabled(c, poolConfig)),
      poolConfig.targetActive,
      now.getTime(),
    );
    formal = filled.formal;
    pool = [
      ...filled.pool,
      ...pool.filter((c) => !candidateEnabled(c, poolConfig)),
    ];
    promoted = filled.promoted;
    const swap = swapWithPool(
      formal,
      pool.filter((c) => candidateEnabled(c, poolConfig)),
      new Set(promoted.map((p) => p.key)),
      now.getTime(),
    );
    formal = swap.formal;
    pool = [
      ...swap.pool,
      ...pool.filter((c) => !candidateEnabled(c, poolConfig)),
    ];
    swapped = swap.swapped;
  }

  if (poolConfig.observationOnly) {
    suggestedPromoted = promoted;
    suggestedSwapped = swapped;
    formal = originalFormal;
    pool = originalPool;
    promoted = [];
    swapped = [];
  }
  const summary: SourcePoolSummary = {
    attempted: probeResults.length,
    skipped: probeResults.filter((x) => x.result.skipped).length,
    discarded,
    elapsedMs: Math.max(0, Date.now() - wallStartMs),
    suggestedPromoted,
    suggestedSwapped,
    synced: Boolean(syncDue),
    ...syncChanges,
    syncErrors,
    probed: probeResults.filter(({ result }) => !result.skipped).length,
    probedValid: probeResults.filter(
      ({ result }) => result.valid && !result.skipped,
    ).length,
    prunedKeys,
    poolSize: pool.length,
    activeValidCount: countActiveValidSources(formal, now.getTime()),
    promoted,
    swapped,
  };

  const allocation = allocateCandidates(
    [...pool, ...(poolConfig.waiting || [])].filter(
      (c) => !collidesWithSources(c, formal),
    ),
    poolConfig,
    now.getTime(),
  );
  pool = allocation.pool;
  poolConfig.waiting = allocation.waiting;
  for (const sub of poolConfig.subscriptions)
    if (sub.stats)
      sub.stats.waiting = allocation.waiting.filter((c) =>
        c.sources?.some((r) => r.subscriptionId === sub.subscriptionId),
      ).length;
  summary.poolSize = pool.length;
  summary.waitingActivated = pool.filter(
    (c) =>
      initialWaiting.has(endpointId(c.api, c.tvboxBinding || c.tvboxManaged)) &&
      initialWaiting.get(
        endpointId(c.api, c.tvboxBinding || c.tvboxManaged),
      ) !== 'paused',
  ).length;
  summary.pausedRestored = pool.filter(
    (c) =>
      initialWaiting.get(
        endpointId(c.api, c.tvboxBinding || c.tvboxManaged),
      ) === 'paused',
  ).length;
  summary.activeWaiting = poolConfig.waiting.filter(
    (c) =>
      c.capacityState !== 'paused' &&
      initialActive.has(endpointId(c.api, c.tvboxBinding || c.tvboxManaged)),
  ).length;
  summary.coolingRestored = recoveredCooling.size;
  for (const [id, record] of Object.entries(evictions)) {
    const saved = record.candidate;
    const hasSources =
      saved &&
      sourcesFor(saved, poolConfig.subscriptions).some((r) =>
        poolConfig.subscriptions.some(
          (s) =>
            s.subscriptionId === r.subscriptionId &&
            (!s.lastListing ||
              s.lastListing.some(
                (x) => x.key === r.upstreamKey && x.api === r.api,
              )),
        ),
      );
    if (
      !record.ignored &&
      record.at &&
      now.getTime() - Date.parse(record.at) >
        SOURCE_POOL_POLICY.evictionRetentionMs &&
      !saved?.legacyUnresolved &&
      !saved?.demoted &&
      saved?.origin !== DEMOTED_ORIGIN &&
      !hasSources
    )
      delete evictions[id];
  }
  if (!options.syncOnly)
    poolConfig.decisionHistory = [
      ...(poolConfig.decisionHistory || []),
      {
        at: nowIso,
        observation: !!poolConfig.observationOnly,
        summary,
        decisions: [
          ...formal,
          ...pool,
          ...Object.values(evictions).flatMap((r) =>
            r.candidate && prunedKeys.includes(r.candidate.key)
              ? [r.candidate]
              : [],
          ),
        ]
          .slice(0, SOURCE_POOL_POLICY.decisionDetails)
          .map((c) => {
            const d = qualityEvidence(c, now.getTime());
            const actions = [...promoted, ...suggestedPromoted];
            const swaps = [...swapped, ...suggestedSwapped];
            const pair = swaps.find(
              (x) => x.in.key === c.key || x.out.key === c.key,
            );
            if (prunedKeys.includes(c.key)) {
              d.reason = 'consecutive_failures_evicted';
              d.cooldownUntil =
                evictions[
                  poolEvictionKey(c.api, c.tvboxBinding || c.tvboxManaged)
                ]?.retryAt;
            } else if (actions.some((x) => x.key === c.key))
              d.reason = 'replenish_playable_deficit';
            else if (pair) {
              d.reason =
                pair.in.key === c.key
                  ? 'swap_quality_and_stability_passed'
                  : 'demoted_for_quality';
              const other = [...originalFormal, ...originalPool].find(
                (x) =>
                  x.key ===
                  (pair.in.key === c.key ? pair.out.key : pair.in.key),
              );
              if (other) d.counterpart = qualityEvidence(other, now.getTime());
            } else if (!heartbeatEnabled)
              d.reason = 'heartbeat_disabled_revalidation_required';
            else if (allStale)
              d.reason = 'formal_evidence_stale_revalidation_required';
            else if (
              'origin' in c &&
              !sourceEnabled(c as PoolCandidate, poolConfig)
            )
              d.reason = 'subscription_inactive';
            else if (
              'origin' in c &&
              formal.some((s) =>
                s.conflictGroups?.some((g) => c.conflictGroups?.includes(g)),
              )
            )
              d.reason = 'conflict_group_occupied';
            else if (d.reason === 'eligible' && 'origin' in c)
              d.reason =
                countActiveValidSources(formal, now.getTime()) >=
                poolConfig.targetActive
                  ? explainSwap(
                      c as PoolCandidate,
                      originalFormal,
                      now.getTime(),
                    )
                  : 'promotion_budget_capacity_or_pending_reservation';
            return d;
          }),
      },
    ].slice(-SOURCE_POOL_POLICY.decisionRounds);
  poolConfig.evictions = evictions;
  target.SourceConfig = formal;
  target.SourcePool = pool;
  target.SourcePoolConfig = options.syncOnly
    ? { ...poolConfig, lastSummary: summary }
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
  if (
    candidate.tvboxManaged &&
    (!isUsableCandidate(candidate) ||
      !sourceEnabled(
        candidate,
        normalizeSourcePoolConfig(config.SourcePoolConfig),
      ))
  )
    return { ok: false, error: 'TVBox 候选尚无实际播放证据，不能晋升' };
  if (
    config.SourcePoolConfig?.evictions?.[
      poolEvictionKey(
        candidate.api,
        candidate.tvboxBinding || candidate.tvboxManaged,
      )
    ]?.ignored
  )
    return { ok: false, error: '此地址已永久忽略，请先解除忽略' };
  if (!isPublicHttpUrl(candidate.api)) {
    return { ok: false, error: '候选源地址指向内网，已拒绝' };
  }
  if (collidesWithSources(candidate, config.SourceConfig)) {
    return { ok: false, error: '正式源中已有相同 key 或 API 的源' };
  }
  config.SourceConfig.push({
    ...candidateToSource(candidate),
    addedByPool: false,
  });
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

/** Explicit administrator actions share endpoint identity and the same capacity allocator. */
export function managePoolRecord(
  config: AdminConfig,
  key: string,
  action:
    | 'ignore'
    | 'restore'
    | 'unignore'
    | 'split_conflict'
    | 'merge_conflict',
  nowMs = Date.now(),
  conflictGroup?: string,
): ActionResult {
  const cfg = normalizeSourcePoolConfig(config.SourcePoolConfig);
  const evictions = cfg.evictions || {};
  const candidate = [
    ...(config.SourcePool || []),
    ...(cfg.waiting || []),
    ...Object.values(evictions).flatMap((r) =>
      r.candidate ? [r.candidate] : [],
    ),
  ].find((c) => c.key === key);
  if (
    !candidate &&
    evictions[key] &&
    (action === 'ignore' || action === 'unignore' || action === 'restore')
  ) {
    if (action === 'restore' && evictions[key].ignored)
      return { ok: false, error: '请先解除永久忽略' };
    evictions[key] = {
      ...evictions[key],
      ignored: action === 'ignore',
      retryAt: new Date(nowMs).toISOString(),
    };
    cfg.evictions = evictions;
    config.SourcePoolConfig = cfg;
    return { ok: true };
  }
  if (!candidate) return { ok: false, error: '候选记录不存在' };
  const id = poolEvictionKey(
    candidate.api,
    candidate.tvboxBinding || candidate.tvboxManaged,
  );
  if (action === 'split_conflict' || action === 'merge_conflict') {
    if (
      action === 'merge_conflict' &&
      (!conflictGroup?.trim() || conflictGroup.length > 80)
    )
      return { ok: false, error: '请选择冲突组' };
    candidate.conflictGroups =
      action === 'split_conflict' ? [] : [conflictGroup || ''];
    candidate.conflictOverride = true;
  } else if (action === 'ignore') {
    evictions[id] = {
      ...evictions[id],
      count: evictions[id]?.count || 0,
      retryAt: new Date(nowMs).toISOString(),
      ignored: true,
      candidate: { ...candidate },
      at: new Date(nowMs).toISOString(),
      reason: 'manual_ignore',
    };
    config.SourcePool = (config.SourcePool || []).filter(
      (c) => poolEvictionKey(c.api, c.tvboxBinding || c.tvboxManaged) !== id,
    );
    cfg.waiting = (cfg.waiting || []).filter(
      (c) => poolEvictionKey(c.api, c.tvboxBinding || c.tvboxManaged) !== id,
    );
  } else {
    if (action === 'restore' && evictions[id]?.ignored)
      return { ok: false, error: '请先解除永久忽略' };
    evictions[id] = {
      ...evictions[id],
      count: evictions[id]?.count || 0,
      retryAt: new Date(nowMs).toISOString(),
      ignored: false,
      candidate,
    };
    const restored = {
      ...candidate,
      consecutiveValid: 0,
      heartbeatFailCount: 0,
      playbackStatus: 'unverified' as const,
      lastPlaybackAt: undefined,
      nextProbeAt: undefined,
    };
    if (!collidesWithSources(restored, config.SourceConfig)) {
      const allocated = allocateCandidates(
        [
          ...(config.SourcePool || []).filter((c) => c.key !== key),
          ...(cfg.waiting || []).filter((c) => c.key !== key),
          restored,
        ],
        cfg,
        nowMs,
      );
      config.SourcePool = allocated.pool;
      cfg.waiting = allocated.waiting;
    }
  }
  cfg.evictions = evictions;
  config.SourcePoolConfig = cfg;
  return { ok: true };
}
export function confirmSubscriptionSnapshot(
  config: AdminConfig,
  subscriptionId: string,
  snapshotId: string,
  nowMs = Date.now(),
): ActionResult {
  const cfg = normalizeSourcePoolConfig(config.SourcePoolConfig);
  const sub = cfg.subscriptions.find(
    (s) =>
      s.format !== 'tvbox' && s.subscriptionId === subscriptionId && s.enabled,
  );
  if (!sub?.pendingSnapshot || sub.pendingSnapshot.id !== snapshotId)
    return { ok: false, error: '快照已变更，请刷新后重新确认' };
  const sites = sub.pendingSnapshot.sites;
  sub.lastListing = sites;
  sub.lastValidCount = sites.length;
  sub.lastSuccessAt = new Date(nowMs).toISOString();
  sub.failureCount = 0;
  sub.nextRetryAt = new Date(
    nowMs + cfg.syncIntervalHours * 3600_000,
  ).toISOString();
  delete sub.lastError;
  delete sub.pendingSnapshot;
  // Confirmation explicitly authorizes all missing mappings in this snapshot.
  let reconciled = reconcileSources(
    [...(config.SourcePool || []), ...(cfg.waiting || [])],
    config.SourceConfig,
    cfg,
    [{ subscriptionId, sites }],
    nowMs,
  );
  reconciled = reconcileSources(
    reconciled.pool,
    reconciled.formal,
    cfg,
    [{ subscriptionId, sites }],
    nowMs,
  );
  const allocated = allocateCandidates(reconciled.pool, cfg, nowMs);
  config.SourceConfig = reconciled.formal;
  config.SourcePool = allocated.pool;
  cfg.waiting = allocated.waiting;
  config.SourcePoolConfig = cfg;
  return { ok: true };
}

/** Administrator confirms only a binding present in the latest successful snapshot. */
export function resolveLegacyCandidate(
  config: AdminConfig,
  key: string,
  subscriptionId: string,
): ActionResult {
  const cfg = normalizeSourcePoolConfig(config.SourcePoolConfig);
  const candidate = [...(config.SourcePool || []), ...(cfg.waiting || [])].find(
    (c) => c.key === key,
  );
  const sub = cfg.subscriptions.find(
    (s) => s.format !== 'tvbox' && s.subscriptionId === subscriptionId,
  );
  const sites = sub?.lastListing?.filter(
    (s) => candidate && endpointId(s.api) === endpointId(candidate.api),
  );
  if (!candidate?.legacyUnresolved || !sub || !sites?.length)
    return { ok: false, error: '请先成功同步订阅，并确认该地址仍在成功快照中' };
  candidate.sources = sites.map((site) => ({
    subscriptionId,
    revision: sub.revision || 1,
    upstreamKey: site.key,
    name: site.name,
    api: site.api,
  }));
  candidate.legacyUnresolved = false;
  // Reuse the existing raw-address/version reset when the confirmed snapshot
  // selects a different request URL for the same normalized endpoint.
  const resolved = reconcileSources([candidate], [], cfg, [], Date.now())
    .pool[0];
  const allocated = allocateCandidates(
    [...(config.SourcePool || []), ...(cfg.waiting || [])].map((c) =>
      c.key === key ? resolved : c,
    ),
    cfg,
    Date.now(),
  );
  config.SourcePool = allocated.pool;
  cfg.waiting = allocated.waiting;
  config.SourcePoolConfig = cfg;
  return { ok: true };
}
