import { compareBridgeGroups } from '../tvbox/bridge-policy';

const COOLDOWN_STORAGE_KEY = 'decotv_source_cooldown_v1';
export const DEFAULT_SOURCE_COOLDOWN_MS = 10 * 60 * 1000; // 10 分钟

type CooldownMap = Record<string, number>;

function readCooldownMap(nowMs = Date.now()): CooldownMap {
  if (typeof window === 'undefined' || !window.sessionStorage) return {};
  try {
    const raw = window.sessionStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as CooldownMap;
    if (!parsed || typeof parsed !== 'object') return {};

    const active: CooldownMap = {};
    for (const [key, expiresAt] of Object.entries(parsed)) {
      if (typeof expiresAt === 'number' && expiresAt > nowMs) {
        active[key] = expiresAt;
      }
    }
    return active;
  } catch {
    return {};
  }
}

function writeCooldownMap(map: CooldownMap): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(COOLDOWN_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore quota / private mode errors
  }
}

/** 记录播放失败的源进入会话级冷却期，期间在候选列表中自动降权到队尾 */
export function recordSourceFailure(
  sourceKey: string,
  cooldownMs = DEFAULT_SOURCE_COOLDOWN_MS,
  nowMs = Date.now(),
): void {
  if (!sourceKey) return;
  const map = readCooldownMap(nowMs);
  map[sourceKey] = nowMs + Math.max(1000, cooldownMs);
  writeCooldownMap(map);
}

/** 播放成功时清除该源的冷却标记 */
export function clearSourceFailure(
  sourceKey: string,
  nowMs = Date.now(),
): void {
  if (!sourceKey) return;
  const map = readCooldownMap(nowMs);
  if (sourceKey in map) {
    delete map[sourceKey];
    writeCooldownMap(map);
  }
}

export function isSourceCoolingDown(
  sourceKey: string,
  nowMs = Date.now(),
): boolean {
  if (!sourceKey) return false;
  const map = readCooldownMap(nowMs);
  return typeof map[sourceKey] === 'number' && map[sourceKey] > nowMs;
}

/** 稳定排序：未冷却源排前面，冷却中的源降权到队尾 */
export function sortSourcesWithCooldown<T extends { source: string }>(
  sources: T[],
  nowMs = Date.now(),
): T[] {
  const map = readCooldownMap(nowMs);
  if (Object.keys(map).length === 0) return sources;

  const healthy: T[] = [];
  const cooling: T[] = [];
  for (const item of sources) {
    if (typeof map[item.source] === 'number' && map[item.source] > nowMs) {
      cooling.push(item);
    } else {
      healthy.push(item);
    }
  }
  return [...healthy, ...cooling];
}

// 每个源只保留最近一周内的 10 次实际播放反馈，不保存片名或地址。
function recentOutcomes(source: string, now: number): number[] {
  try {
    const data = JSON.parse(
      localStorage.getItem('deco_outcomes:' + source) || '[]',
    );
    return Array.isArray(data)
      ? data
          .filter(
            (t) =>
              Number.isFinite(t) &&
              Math.abs(t) > now - 7 * 86400000 &&
              Math.abs(t) <= now,
          )
          .slice(-10)
      : [];
  } catch {
    return [];
  }
}

export function recordPlaybackOutcome(
  source: string,
  success: boolean,
  now = Date.now(),
) {
  if (!source) return;
  const data = recentOutcomes(source, now);
  data.push(success ? now : -now);
  try {
    localStorage.setItem(
      'deco_outcomes:' + source,
      JSON.stringify(data.slice(-10)),
    );
  } catch {
    // 存储不可用时仍可按本次测速选择。
  }
}

export function sortByPlaybackHistory<
  T extends { source: string; bridge_supplement?: boolean },
>(sources: T[], now = Date.now()): T[] {
  const scored = sources.map((item) => {
    const data = recentOutcomes(item.source, now);
    const failures = data.filter((t) => t < 0).length;
    return { item, penalty: failures / (data.length + 2) };
  });
  return sortSourcesWithCooldown(
    scored
      .sort(
        (a, b) => a.penalty - b.penalty || compareBridgeGroups(a.item, b.item),
      )
      .map((entry) => entry.item),
    now,
  );
}
