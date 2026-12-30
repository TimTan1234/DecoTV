import { compatibleDuration, matchEpisode } from './episode-match';
import { compareBridgeGroups } from '../tvbox/bridge-policy';
import type { VideoSourceTestResult } from '../utils';
import { normalizeResolutionLevel } from '../video-quality';

const STARTUP_TIE_BREAKER_MS = 750;

// 1080P 点播码率约 3-6 Mbps（0.4-0.75 MB/s），留 1.5 倍余量。
export const SUFFICIENT_SPEED_1080P_KBPS = 600;
export const SUFFICIENT_SPEED_720P_KBPS = 350;

function comparePositiveLowerFirst(
  a: number | undefined,
  b: number | undefined,
): number {
  const hasA = typeof a === 'number' && Number.isFinite(a) && a > 0;
  const hasB = typeof b === 'number' && Number.isFinite(b) && b > 0;
  if (hasA !== hasB) return hasA ? -1 : 1;
  return hasA && hasB ? (a as number) - (b as number) : 0;
}

export function hasMeasuredMediaThroughput(
  result: VideoSourceTestResult | undefined,
): boolean {
  return Boolean(
    result &&
    !result.hasError &&
    Number.isFinite(result.speedKBps) &&
    (result.speedKBps || 0) > 0,
  );
}

export function isVerifiedPlaybackResult(
  result: VideoSourceTestResult | undefined,
): boolean {
  return Boolean(
    result &&
    !result.hasError &&
    (hasMeasuredMediaThroughput(result) ||
      (result.status === 'ok' && result.playable)),
  );
}

export function isPlayableFallbackResult(
  result: VideoSourceTestResult | undefined,
): boolean {
  if (!result || result.hasError || result.mediaType === 'page') return false;
  if (isVerifiedPlaybackResult(result)) return true;
  if (result.status !== 'partial') return false;
  if (
    result.failureKind === 'resolver' ||
    result.failureKind === 'timeout' ||
    result.failureKind === 'manifest' ||
    result.failureKind === 'network'
  ) {
    return false;
  }

  return Boolean(
    result.playable ||
    result.failureKind === 'fragment' ||
    (result.pingTime || 0) > 0,
  );
}

/** 只是当时没测完（超时），值得重新验证或直接尝试播放 */
export function isRetryableProbeResult(
  result: VideoSourceTestResult | undefined,
): boolean {
  return Boolean(
    result &&
    !result.hasError &&
    result.status === 'partial' &&
    result.failureKind === 'timeout',
  );
}

export function getPlaybackEvidenceTier(
  result: VideoSourceTestResult | undefined,
): number {
  if (!result) return 4;
  if (result.hasError || result.status === 'failed') return 5;
  if (hasMeasuredMediaThroughput(result)) return 0;
  if (result.status === 'ok' && result.playable) return 1;
  if (result.status === 'partial' || result.pingTime > 0) return 2;
  return 3;
}

/** 分辨率档位：1=1080p+够快，2=720p 够快，3=1080p+偏慢，4=其他 */
export type ResolutionSpeedTier = 1 | 2 | 3 | 4;

/** 该分辨率下流畅播放所需的速度；720p 之外（含未知）按 1080P 保守处理 */
export function getSufficientSpeedKBps(level: number): number {
  return level >= 720 && level < 1080
    ? SUFFICIENT_SPEED_720P_KBPS
    : SUFFICIENT_SPEED_1080P_KBPS;
}

/** 仅对已实测速度的结果分档，没有速度的一律算「其他」 */
export function getResolutionSpeedTier(
  result: VideoSourceTestResult | undefined,
): ResolutionSpeedTier {
  if (!result || !hasMeasuredMediaThroughput(result)) return 4;
  const level = normalizeResolutionLevel(result.quality);
  const required =
    result.bandwidthBps && result.bandwidthBps > 0
      ? (result.bandwidthBps * 1.3) / 8192
      : getSufficientSpeedKBps(level);
  const effectiveSpeed = Math.min(
    result.speedKBps || 0,
    result.recentThroughputKBps || result.speedKBps || 0,
    result.lowPercentileThroughputKBps || result.speedKBps || 0,
  );
  const rate = Math.max(1, result.playbackRate || 1);
  const enough = effectiveSpeed >= required * rate;
  if (level >= 1080) return enough ? 1 : 3;
  if (level >= 720 && enough) return 2;
  return 4;
}

/** 在可播放结果中优先选择流畅高清；标清只作候补。 */
export function playbackPriority(
  result: VideoSourceTestResult | undefined,
): number {
  if (!result) return 4;
  const height =
    normalizeResolutionLevel(result.quality) || result.observedHeight || 0;
  if (result.cooling) return 3;
  if (height > 0 && height < 720) return 2;
  if (height < (result.preferredMinHeight || 720)) return 1;
  return getResolutionSpeedTier(result) <= 2 ? 0 : 1;
}

export function comparePlaybackMetrics(
  a: VideoSourceTestResult | undefined,
  b: VideoSourceTestResult | undefined,
  sourceA?: { source: string; bridge_supplement?: boolean },
  sourceB?: { source: string; bridge_supplement?: boolean },
): number {
  if (isVerifiedPlaybackResult(a) && isVerifiedPlaybackResult(b)) {
    const hasLiveEvidence = Boolean(
      a?.playbackProgressRate !== undefined ||
      b?.playbackProgressRate !== undefined ||
      a?.recentThroughputKBps !== undefined ||
      a?.lowPercentileThroughputKBps !== undefined ||
      b?.recentThroughputKBps !== undefined ||
      b?.lowPercentileThroughputKBps !== undefined,
    );
    if (hasLiveEvidence) {
      const sustainableA = isSustainableQuality(a);
      const sustainableB = isSustainableQuality(b);
      if (sustainableA !== sustainableB) return sustainableA ? -1 : 1;
      const evidenceA = a?.evidenceSource === 'browser' ? 0 : 1;
      const evidenceB = b?.evidenceSource === 'browser' ? 0 : 1;
      if (evidenceA !== evidenceB) return evidenceA - evidenceB;
    }
    const priority = playbackPriority(a) - playbackPriority(b);
    if (priority) return priority;
  }
  const tierDifference =
    getPlaybackEvidenceTier(a) - getPlaybackEvidenceTier(b);
  if (tierDifference !== 0) return tierDifference;
  if (!a || !b) return 0;

  const resolutionDifference =
    getResolutionSpeedTier(a) - getResolutionSpeedTier(b);
  if (resolutionDifference !== 0) return resolutionDifference;

  const startupDifference = comparePositiveLowerFirst(
    a.startupTimeMs,
    b.startupTimeMs,
  );

  if (Math.abs(startupDifference) > STARTUP_TIE_BREAKER_MS) {
    return startupDifference;
  }

  // Only prefer the primary when the evidence, quality and start times
  // are comparable. Never keep a stalling line ahead of a usable backup.
  const order = compareBridgeGroups(sourceA, sourceB);
  if (order) return order;

  const speedDifference = (b.speedKBps || 0) - (a.speedKBps || 0);
  if (speedDifference !== 0) return speedDifference;

  if (startupDifference !== 0) {
    return startupDifference;
  }

  return comparePositiveLowerFirst(a.pingTime, b.pingTime);
}

export function isSustainableQuality(
  result: VideoSourceTestResult | undefined,
  playbackRate = result?.playbackRate || 1,
) {
  if (!result || !isVerifiedPlaybackResult(result)) return false;
  const required =
    (result.bandwidthBps && result.bandwidthBps > 0
      ? (result.bandwidthBps * 1.3) / 8192
      : getSufficientSpeedKBps(normalizeResolutionLevel(result.quality))) *
    Math.max(1, playbackRate);
  const low =
    result.lowPercentileThroughputKBps ||
    result.recentThroughputKBps ||
    result.speedKBps ||
    0;
  return (
    low >= required &&
    (result.playbackProgressRate === undefined ||
      result.playbackProgressRate >= 0.85) &&
    (result.stallCount === undefined ||
      result.stallCount < 2 ||
      (result.stallDurationSeconds || 0) < 3) &&
    (result.fragmentFailureRate === undefined ||
      result.fragmentFailureRate < 0.2)
  );
}

/**
 * 本集换源候选：优先实测可播的源，其次可连通的源；都没有时，
 * 测速超时、尚未测完或只有缓存占位的源也拿来尝试播放，而不是直接报错。
 * 和当前源（或彼此）媒体指纹相同的线路是同一服务器上的同一视频，只保留一个。
 */
export function rankBackupSources<
  T extends {
    source: string;
    id: string;
    episodes: string[];
    bridge_supplement?: boolean;
  },
>(
  sources: T[],
  results: Map<string, VideoSourceTestResult>,
  episodeIndex: number,
  activeKey: string,
  activeUrl: string | undefined,
  failed: Set<string>,
  current?: T | null,
  duration?: number,
  position?: number,
): T[] {
  const key = (item: T) => item.source + '-' + item.id;
  const activeFingerprint = results.get(activeKey)?.mediaFingerprint;
  const candidates = sources.filter((item) => {
    const index = matchEpisode(item, episodeIndex, current);
    const url = item.episodes?.[index]?.trim();
    const result = results.get(key(item));
    return (
      url &&
      url !== activeUrl?.trim() &&
      key(item) !== activeKey &&
      !failed.has(key(item) + '-' + index) &&
      compatibleDuration(duration, result?.durationSeconds, position) &&
      !(activeFingerprint && result?.mediaFingerprint === activeFingerprint)
    );
  });
  const measured = (item: T) => {
    const result = results.get(key(item));
    return result && !result.fromCache ? result : undefined;
  };
  const verified = candidates.filter((item) =>
    isVerifiedPlaybackResult(measured(item)),
  );
  const playable = candidates.filter((item) =>
    isPlayableFallbackResult(measured(item)),
  );
  const retryable = candidates.filter((item) => {
    const result = results.get(key(item));
    return !result || result.fromCache || isRetryableProbeResult(result);
  });
  const tier = verified.length
    ? verified
    : playable.length
      ? playable
      : retryable;
  const seen = new Set<string>();
  return [...tier]
    .sort((a, b) =>
      comparePlaybackMetrics(results.get(key(a)), results.get(key(b)), a, b),
    )
    .filter((item) => {
      const fingerprint = results.get(key(item))?.mediaFingerprint;
      if (!fingerprint) return true;
      if (seen.has(fingerprint)) return false;
      seen.add(fingerprint);
      return true;
    });
}
