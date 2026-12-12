/**
 * 每个源在本机实际播放时的分片下载速度（KB/s，指数平均）。
 * 只存源名和速度，不存片名或地址。3 天内、至少 3 个分片的记录才采信。
 */
const PREFIX = 'deco_kbps:';
const MAX_AGE_MS = 3 * 86400000;
const MIN_SAMPLES = 3;
const MIN_FRAGMENT_BYTES = 100 * 1024;

interface Entry {
  kbps: number;
  at: number;
  n: number;
}

function read(source: string): Entry | null {
  try {
    const entry = JSON.parse(localStorage.getItem(PREFIX + source) || 'null');
    return entry && Number.isFinite(entry.kbps) ? entry : null;
  } catch {
    return null;
  }
}

export function recordSourceThroughput(
  source: string,
  bytes: number,
  elapsedMs: number,
  now = Date.now(),
) {
  if (!source || bytes < MIN_FRAGMENT_BYTES || !(elapsedMs > 0)) return;
  const kbps = bytes / 1024 / (elapsedMs / 1000);
  const previous = read(source);
  const fresh = previous && now - previous.at < MAX_AGE_MS ? previous : null;
  const entry: Entry = fresh
    ? { kbps: fresh.kbps * 0.7 + kbps * 0.3, at: now, n: fresh.n + 1 }
    : { kbps, at: now, n: 1 };
  try {
    localStorage.setItem(PREFIX + source, JSON.stringify(entry));
  } catch {
    // 存储不可用时只用本次测速
  }
}

export function getSourceThroughput(
  source: string,
  now = Date.now(),
): number | undefined {
  const entry = read(source);
  if (!entry || entry.n < MIN_SAMPLES || now - entry.at >= MAX_AGE_MS) {
    return undefined;
  }
  return entry.kbps;
}

/** 测速只是一次短采样；本机播放记录更慢时以播放记录为准 */
export function applyThroughputHistory<T extends { speedKBps?: number }>(
  result: T,
  source: string,
  now = Date.now(),
): T {
  const history = getSourceThroughput(source, now);
  if (history === undefined || !(result.speedKBps && result.speedKBps > 0)) {
    return result;
  }
  return { ...result, speedKBps: Math.min(result.speedKBps, history) };
}
