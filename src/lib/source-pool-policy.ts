/** Shared, bounded NAS background policy. All times are UTC milliseconds. */
export const SOURCE_POOL_POLICY = {
  maxCandidates: 200,
  rotationMs: 24 * 3600_000,
  evictionRetentionMs: 90 * 86400_000,
  decisionRounds: 30,
  decisionDetails: 260,
  evidenceMs: 6 * 3600_000,
  maxPromotions: 2,
  historySize: 30,
  minSwapSamples: 5,
  minSuccessRate: 0.8,
  swapCooldownMs: 48 * 3600_000,
  retryMs: [15 * 60_000, 3600_000, 3 * 3600_000, 6 * 3600_000],
  evictionMs: [1, 3, 7, 30].map((days) => days * 86400_000),
} as const;

export function recentEvidence(at: string | undefined, nowMs: number): boolean {
  const time = Date.parse(at || '');
  return (
    Number.isFinite(time) &&
    time <= nowMs &&
    nowMs - time <= SOURCE_POOL_POLICY.evidenceMs
  );
}
