import type { SourceConfigEntry, SourcePoolDecision } from './admin.types';
import { recentEvidence } from './source-pool-policy';
export function qualityEvidence(
  s: SourceConfigEntry,
  nowMs: number,
): SourcePoolDecision {
  const samples = s.playbackHistory || [];
  const speeds = samples.flatMap((x) =>
    x.passed && typeof x.speedMbps === 'number' ? [x.speedMbps] : [],
  );
  const mean = speeds.reduce((a, b) => a + b, 0) / (speeds.length || 1);
  const speedDeviation = Math.sqrt(
    speeds.reduce((a, b) => a + (b - mean) ** 2, 0) / (speeds.length || 1),
  );
  const at = Date.parse(s.lastPlaybackAt || '');
  const cooldown = Date.parse(s.swapCooldownUntil || '');
  const consecutive =
    (s as SourceConfigEntry & { consecutiveValid?: number }).consecutiveValid ||
    0;
  const reason =
    s.legacyUnresolved && !s.demoted
      ? 'legacy_unresolved'
      : s.disabled
        ? 'manual_disabled'
        : cooldown > nowMs
          ? 'swap_cooldown'
          : s.lastHeartbeatStatus === 'invalid'
            ? 'probe_failed'
            : s.playbackStatus !== 'passed'
              ? 'playback_unverified'
              : !recentEvidence(s.lastPlaybackAt, nowMs)
                ? 'evidence_stale'
                : consecutive < 2
                  ? 'insufficient_consecutive_passes'
                  : 'eligible';
  const peak = Date.parse(s.lastPeakAt || '');
  const speed = s.lastHeartbeatSpeedMbps;
  return {
    key: s.key,
    reason,
    samples: samples.length,
    successRate: samples.filter((x) => x.passed).length / (samples.length || 1),
    speedMbps:
      speed !== undefined &&
      peak <= nowMs &&
      nowMs - peak <= 3 * 86400_000 &&
      s.lastPeakSpeedMbps !== undefined
        ? Math.min(speed, s.lastPeakSpeedMbps)
        : speed,
    speedDeviation,
    height: s.lastHeartbeatHeight,
    evidenceAgeMs: Number.isFinite(at) ? nowMs - at : undefined,
    cooldownUntil: s.swapCooldownUntil,
  };
}

export const POOL_REASON_LABELS: Record<string, string> = {
  legacy_unresolved: '旧候选来源待确认',
  formal_members_protected_or_unverified: '正式成员受保护、待验证或冷却中',
  formal_swap_samples_insufficient: '正式成员换优样本不足',
  success_rate_below_formal: '候选成功率低于正式源',
  quality_downgrade_protected: '画质降级保护',
  swap_speed_threshold_not_met: '速度未达到换优门槛',
  swap_budget_or_target_limit: '本轮换优名额已用尽或目标限制',
  eligible: '具备补源资格',
  manual_disabled: '手动禁用',
  swap_cooldown: '换优冷却中',
  probe_failed: '最近检测失败',
  playback_unverified: '尚无播放通过证据',
  evidence_stale: '播放证据已过期或时间异常',
  insufficient_consecutive_passes: '连续播放通过不足两次',
  replenish_playable_deficit: '补充近期可播数量缺口',
  swap_quality_and_stability_passed: '画质、速度和稳定性满足换优门槛',
  demoted_for_quality: '换优降级，需重新验证',
  heartbeat_disabled_revalidation_required: '心跳关闭，暂停自动操作并等待复验',
  formal_evidence_stale_revalidation_required:
    '正式源证据整体过期，等待心跳复验',
  subscription_inactive: '所有订阅来源均已停用或失效',
  conflict_group_occupied: '冲突组已有正式线路',
  consecutive_failures_evicted: '连续失败达到淘汰门槛',
  swap_insufficient_samples: '换优样本不足五次',
  swap_success_rate_below_threshold: '换优成功率不足80%',
  target_satisfied_or_swap_quality_threshold:
    '可播数量已满足目标，未达到换优条件',
  promotion_budget_capacity_or_pending_reservation:
    '本轮预算、容量或待验证预留限制',
};
