'use client';
import { useState } from 'react';

import type { AdminConfig, SourcePoolConfig } from '@/lib/admin.types';
import { endpointId, sourceEnabled } from '@/lib/source-pool-model';
import { recentEvidence } from '@/lib/source-pool-policy';
import { POOL_REASON_LABELS, qualityEvidence } from '@/lib/source-pool-quality';

import { buttonStyles } from './styles';

export default function SourcePoolDetails({
  config,
  poolConfig,
  action,
}: {
  config: AdminConfig;
  poolConfig: SourcePoolConfig;
  action: (body: Record<string, unknown>) => void;
}) {
  const [filter, setFilter] = useState('all');
  const now = Date.now();
  const formal = config.SourceConfig || [];
  const passed = formal.filter(
    (s) =>
      !s.disabled &&
      s.playbackStatus === 'passed' &&
      recentEvidence(s.lastPlaybackAt, now),
  ).length;
  const failed = formal.filter(
    (s) => !s.disabled && s.lastHeartbeatStatus === 'invalid',
  ).length;
  const entries = Object.entries(poolConfig.evictions || {});
  return (
    <div className='space-y-3 text-xs text-[var(--ink-secondary)]'>
      <div>
        正式源：可播 {passed} · 失效 {failed} · 待验证{' '}
        {formal.filter((s) => !s.disabled).length - passed - failed} · 禁用{' '}
        {formal.filter((s) => s.disabled).length} · 超额{' '}
        {Math.max(0, passed - poolConfig.targetActive)} · 等待{' '}
        {poolConfig.waiting?.filter((c) => c.capacityState !== 'paused')
          .length || 0}{' '}
        · 暂停{' '}
        {poolConfig.waiting?.filter((c) => c.capacityState === 'paused')
          .length || 0}
      </div>
      <div>
        最近同步：新增 {poolConfig.lastSummary?.syncAdded || 0} · 删除{' '}
        {poolConfig.lastSummary?.syncRemoved || 0} · 关联新增{' '}
        {poolConfig.lastSummary?.syncBindingsAdded || 0} / 解绑{' '}
        {poolConfig.lastSummary?.syncBindingsRemoved || 0} · 等待入池{' '}
        {poolConfig.lastSummary?.waitingActivated || 0} · 暂停恢复{' '}
        {poolConfig.lastSummary?.pausedRestored || 0} · 冷却重新排队{' '}
        {poolConfig.lastSummary?.coolingRestored || 0}
      </div>
      <details>
        <summary className='cursor-pointer'>旧候选来源待确认</summary>
        {[...(config.SourcePool || []), ...(poolConfig.waiting || [])]
          .filter((c) => c.legacyUnresolved)
          .map((c) => (
            <div key={c.key} className='flex flex-wrap gap-2 p-2'>
              <span>
                {c.name} · 历史来源 {c.origin} · 待确认，不自动检测或晋升
              </span>
              <select
                aria-label='确认旧候选来源'
                value=''
                className='bg-[var(--bg-canvas)] rounded'
                onChange={(e) =>
                  action({
                    action: 'resolve_legacy',
                    key: c.key,
                    subscriptionId: e.target.value,
                  })
                }
              >
                <option value=''>选择成功快照中的来源…</option>
                {poolConfig.subscriptions
                  .filter((s) =>
                    s.lastListing?.some(
                      (x) => endpointId(x.api) === endpointId(c.api),
                    ),
                  )
                  .map((s) => (
                    <option key={s.subscriptionId} value={s.subscriptionId}>
                      {s.name}
                    </option>
                  ))}
              </select>
              <button
                className={buttonStyles.secondarySmall}
                onClick={() => action({ action: 'ignore', key: c.key })}
              >
                永久忽略
              </button>
            </div>
          ))}
      </details>
      <details>
        <summary className='cursor-pointer'>订阅同步状态与快照确认</summary>
        <div className='space-y-2 mt-2'>
          {poolConfig.subscriptions.map((s) => (
            <div
              key={s.subscriptionId || s.url}
              className='p-2 rounded border border-[var(--border-subtle)] flex flex-wrap gap-2 items-center'
            >
              <strong>{s.name}</strong>
              <span>
                {s.enabled ? '启用' : '停用'} · 版本 {s.revision || 1}
              </span>
              <span>
                上次成功{' '}
                {s.lastSuccessAt
                  ? new Date(s.lastSuccessAt).toLocaleString()
                  : '尚无'}
              </span>
              <span>
                下次请求{' '}
                {s.nextRetryAt
                  ? new Date(s.nextRetryAt).toLocaleString()
                  : '到期'}
              </span>
              <span>
                总量 {s.stats?.total ?? s.lastValidCount ?? 0} · 新增{' '}
                {s.stats?.added || 0} · 过滤后{' '}
                {s.stats?.filtered ?? s.lastListing?.length ?? 0} · 共享{' '}
                {s.stats?.shared || 0} · 冲突 {s.stats?.conflicts || 0} · 等待{' '}
                {s.stats?.waiting || 0}
              </span>
              {s.lastError && (
                <span className='text-red-400'>{s.lastError}</span>
              )}
              <button
                disabled={!s.enabled}
                className={buttonStyles.secondarySmall}
                onClick={() =>
                  action({
                    action: 'retry_subscription',
                    subscriptionId: s.subscriptionId,
                  })
                }
              >
                单独重试
              </button>
              {s.pendingSnapshot && (
                <>
                  <span>
                    异常快照：{s.lastValidCount || 0} →{' '}
                    {s.pendingSnapshot.sites.length}
                  </span>
                  <button
                    className={buttonStyles.secondarySmall}
                    onClick={() =>
                      action({
                        action: 'confirm_snapshot',
                        subscriptionId: s.subscriptionId,
                        snapshotId: s.pendingSnapshot?.id,
                      })
                    }
                  >
                    确认应用此快照
                  </button>
                  <details>
                    <summary>查看快照差异</summary>
                    <div>
                      移除或改址：
                      {(s.lastListing || [])
                        .filter(
                          (x) =>
                            !s.pendingSnapshot?.sites.some(
                              (y) => y.key === x.key && y.api === x.api,
                            ),
                        )
                        .map((x) => `${x.name} (${x.key})`)
                        .join('、') || '无'}
                    </div>
                    <div>
                      新增或改址：
                      {s.pendingSnapshot.sites
                        .filter(
                          (x) =>
                            !s.lastListing?.some(
                              (y) => y.key === x.key && y.api === x.api,
                            ),
                        )
                        .map((x) => `${x.name} (${x.key})`)
                        .join('、') || '无'}
                    </div>
                  </details>
                </>
              )}
            </div>
          ))}
        </div>
      </details>
      <details>
        <summary className='cursor-pointer'>候选质量与备用线路</summary>
        <div className='space-y-2 mt-2'>
          <select
            aria-label='候选筛选'
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className='bg-[var(--bg-canvas)] rounded p-1'
          >
            <option value='all'>全部候选</option>
            <option value='pending'>待验证</option>
            <option value='eligible'>可补源</option>
            <option value='alternate'>备用线路</option>
          </select>
          {(config.SourcePool || [])
            .filter(
              (c) =>
                filter === 'all' ||
                (filter === 'pending' &&
                  qualityEvidence(c, now).reason !== 'eligible') ||
                (filter === 'eligible' &&
                  qualityEvidence(c, now).reason === 'eligible' &&
                  sourceEnabled(c, poolConfig)) ||
                (filter === 'alternate' && !!c.conflictGroups?.length),
            )
            .map((c) => {
              const q = qualityEvidence(c, now);
              if (!c.legacyUnresolved && !sourceEnabled(c, poolConfig))
                q.reason = 'subscription_inactive';
              return (
                <div
                  key={c.key}
                  className='p-2 border border-[var(--border-subtle)] rounded flex flex-wrap gap-2 items-center'
                >
                  <strong>{c.name}</strong>
                  <span>
                    来源{' '}
                    {c.sources
                      ?.map(
                        (r) =>
                          poolConfig.subscriptions.find(
                            (s) => s.subscriptionId === r.subscriptionId,
                          )?.name || '已删除',
                      )
                      .join('、') || c.origin}
                  </span>
                  <span>
                    别名 {c.aliases?.join('、') || c.name} ·{' '}
                    {c.conflictGroups?.length ? '冲突备用' : '独立线路'}
                  </span>
                  <span>
                    成功率 {(q.successRate * 100).toFixed(0)}% / {q.samples}{' '}
                    样本 · {q.height || '?'}p · {q.speedMbps ?? '?'} Mbps · 波动{' '}
                    {q.speedDeviation?.toFixed(2)} · 证据年龄{' '}
                    {q.evidenceAgeMs === undefined
                      ? '无'
                      : `${Math.round(q.evidenceAgeMs / 60000)}分钟`}
                  </span>
                  <span>
                    晋升状态{' '}
                    {formal.some((s) =>
                      s.conflictGroups?.some((g) =>
                        c.conflictGroups?.includes(g),
                      ),
                    )
                      ? POOL_REASON_LABELS.conflict_group_occupied
                      : POOL_REASON_LABELS[q.reason] || q.reason}{' '}
                    · 冷却 {q.cooldownUntil || '无'}
                  </span>
                  {c.conflictGroups?.length ? (
                    <button
                      className={buttonStyles.secondarySmall}
                      onClick={() =>
                        action({ action: 'split_conflict', key: c.key })
                      }
                    >
                      拆分冲突组
                    </button>
                  ) : null}
                  <input
                    aria-label='创建冲突组'
                    placeholder='新组名，回车合并'
                    maxLength={80}
                    className='w-40 rounded bg-[var(--bg-canvas)] p-1'
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && e.currentTarget.value.trim()) {
                        action({
                          action: 'merge_conflict',
                          key: c.key,
                          conflictGroup: e.currentTarget.value.trim(),
                        });
                        e.currentTarget.value = '';
                      }
                    }}
                  />
                  <select
                    aria-label='合并到冲突组'
                    className='bg-[var(--bg-canvas)] rounded max-w-48'
                    value=''
                    onChange={(e) =>
                      action({
                        action: 'merge_conflict',
                        key: c.key,
                        conflictGroup: e.target.value,
                      })
                    }
                  >
                    <option value=''>合并到冲突组…</option>
                    {[
                      ...new Set(
                        (config.SourcePool || []).flatMap(
                          (x) => x.conflictGroups || [],
                        ),
                      ),
                    ].map((g) => (
                      <option key={g} value={g}>
                        {g}
                      </option>
                    ))}
                  </select>
                  <button
                    className={buttonStyles.secondarySmall}
                    onClick={() => action({ action: 'ignore', key: c.key })}
                  >
                    永久忽略
                  </button>
                </div>
              );
            })}
        </div>
      </details>
      <details>
        <summary className='cursor-pointer'>满池等待队列</summary>
        <div className='space-y-1 mt-2'>
          {(poolConfig.waiting || []).map((c) => (
            <div key={c.key}>
              {c.name} ·{' '}
              {c.demoted
                ? '受保护降级源'
                : c.capacityState === 'paused'
                  ? '来源暂停（不占活跃容量）'
                  : '等待公平分配'}{' '}
              · 入队 {c.queuedAt || '历史记录'}
            </div>
          ))}
        </div>
      </details>
      <details>
        <summary className='cursor-pointer'>
          冷却池及永久忽略（{entries.length}）
        </summary>
        <div className='space-y-2 mt-2'>
          {entries.map(([recordKey, r], i) => (
            <div
              key={i}
              className='flex flex-wrap gap-2 items-center p-2 border border-[var(--border-subtle)] rounded'
            >
              <strong>{r.candidate?.name || '旧端点记录'}</strong>
              <span>
                {r.ignored ? '永久忽略' : '冷却'} · {r.reason || '历史淘汰'} ·{' '}
                {r.count} 次 · 重试 {r.retryAt}
              </span>
              {!r.candidate && r.ignored && (
                <button
                  className={buttonStyles.secondarySmall}
                  onClick={() => action({ action: 'unignore', key: recordKey })}
                >
                  解除忽略，等待订阅同步
                </button>
              )}
              {r.candidate && (
                <button
                  className={buttonStyles.secondarySmall}
                  onClick={() =>
                    action({
                      action: r.ignored ? 'unignore' : 'restore',
                      key: r.candidate?.key,
                    })
                  }
                >
                  {r.ignored ? '解除忽略并待验证' : '恢复到待验证'}
                </button>
              )}
            </div>
          ))}
        </div>
      </details>
      <details>
        <summary className='cursor-pointer'>
          实际操作、观察建议与决策历史
        </summary>
        <div className='space-y-2 mt-2'>
          {[...(poolConfig.decisionHistory || [])].reverse().map((h, i) => (
            <details
              key={i}
              className='p-2 border border-[var(--border-subtle)] rounded'
            >
              <summary>
                {h.at} · {h.observation ? '观察' : '执行'} · 实际补源{' '}
                {h.summary.promoted.length} / 换优 {h.summary.swapped.length} ·
                建议补源 {h.summary.suggestedPromoted?.length || 0} / 换优{' '}
                {h.summary.suggestedSwapped?.length || 0}
              </summary>
              <div>
                实际补源：{h.summary.promoted.map((x) => x.name).join('、')} ·
                建议补源：
                {h.summary.suggestedPromoted?.map((x) => x.name).join('、')}
              </div>
              <div>
                实际换优：
                {h.summary.swapped
                  .map((x) => `${x.out.name} → ${x.in.name}`)
                  .join('、')}{' '}
                · 建议换优：
                {h.summary.suggestedSwapped
                  ?.map((x) => `${x.out.name} → ${x.in.name}`)
                  .join('、')}
              </div>
              {h.decisions.map((d, j) => (
                <div key={j}>
                  {d.key} · {POOL_REASON_LABELS[d.reason] || d.reason} ·{' '}
                  {d.samples}样本 · 成功率
                  {Math.round(d.successRate * 100)}% · {d.height || '?'}p ·{' '}
                  {d.speedMbps ?? '?'}Mbps · 波动{d.speedDeviation?.toFixed(2)}{' '}
                  · 证据年龄{d.evidenceAgeMs ?? '?'}ms · 冷却
                  {d.cooldownUntil || '无'}
                  {d.counterpart && (
                    <span>
                      {' '}
                      · 对方 {d.counterpart.key}：{d.counterpart.samples}样本 /{' '}
                      {Math.round(d.counterpart.successRate * 100)}% /{' '}
                      {d.counterpart.height || '?'}p /{' '}
                      {d.counterpart.speedMbps ?? '?'}Mbps
                    </span>
                  )}
                </div>
              ))}
            </details>
          ))}
        </div>
      </details>
    </div>
  );
}
