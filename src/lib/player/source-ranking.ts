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
  const enough = (result.speedKBps || 0) >= getSufficientSpeedKBps(level);
  if (level >= 1080) return enough ? 1 : 3;
  if (level >= 720 && enough) return 2;
  return 4;
}

export function comparePlaybackMetrics(
  a: VideoSourceTestResult | undefined,
  b: VideoSourceTestResult | undefined,
): number {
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

  const speedDifference = (b.speedKBps || 0) - (a.speedKBps || 0);
  if (speedDifference !== 0) return speedDifference;

  if (startupDifference !== 0) {
    return startupDifference;
  }

  return comparePositiveLowerFirst(a.pingTime, b.pingTime);
}
