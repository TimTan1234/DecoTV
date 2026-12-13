'use client';

import { useCallback, useEffect, useState } from 'react';

import type { TvboxBridgeConfig } from '@/lib/admin.types';

import { buttonStyles } from './styles';

const endpoint = '/api/admin/tvbox/bridge';

type Stage = { ok: boolean; at: string; code?: string };
type Status = {
  configured: boolean;
  configId?: string;
  localMode?: boolean;
  saved: TvboxBridgeConfig | null;
  adminVersion?: string;
  approval?: 'none' | 'legacy' | 'unverified' | 'current' | 'stale';
  health?: { ready: boolean; version?: string; error?: string };
  remote?: {
    configId: string;
    revision: number;
    identity: string;
    sources: {
      id: string;
      name: string;
      reason?: string;
      is_adult?: boolean;
    }[];
  };
  remoteError?: string;
  stages?: Record<string, Partial<Record<'search' | 'detail' | 'play', Stage>>>;
  error?: string;
};

const stageLabel = { search: '搜索', detail: '详情', play: '解析' } as const;

export default function TvboxBridge({
  refreshConfig,
}: {
  refreshConfig: () => Promise<void>;
}) {
  const [status, setStatus] = useState<Status>();
  const [approved, setApproved] = useState<Set<string>>(new Set());
  const [enabled, setEnabled] = useState(false);
  const [autoRecovery, setAutoRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const response = await fetch(endpoint, { cache: 'no-store' });
      const result = (await response.json()) as Status;
      if (!response.ok) throw new Error(result.error || '读取 Bridge 状态失败');
      setStatus(result);
      setEnabled(Boolean(result.saved?.enabled));
      setAutoRecovery(Boolean(result.saved?.autoRecovery));
      setApproved(new Set(result.saved?.sources.map((source) => source.id)));
      setMessage('');
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : '读取 Bridge 状态失败',
      );
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function post(body: Record<string, unknown>, done: string) {
    if (!status) return;
    setBusy(true);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ ...body, adminVersion: status.adminVersion }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || '保存失败');
      await refreshConfig();
      await load();
      setMessage(
        done.replace('{n}', String(result.saved?.sources.length ?? 0)),
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存失败');
      setBusy(false);
    }
  }

  // Binds the approval to exactly the registry the owner is looking at.
  const save = () =>
    status?.remote &&
    post(
      {
        action: 'approve',
        configId: status.remote.configId,
        expectedRevision: status.remote.revision,
        expectedIdentity: status.remote.identity,
        enabled,
        autoRecovery,
        approved: [...approved],
      },
      '已保存，批准 {n} 个站点',
    );
  // Narrowing changes work while the Bridge is offline or undeployed.
  const restrict = (body: Record<string, unknown>, done: string) =>
    post({ action: 'restrict', ...body }, done);

  if (!status)
    return message ? (
      <p className='text-sm text-[var(--ink-secondary)]'>{message}</p>
    ) : null;
  const savedKeys = new Map(
    status.saved?.sources.map((source) => [source.id, source.key]),
  );
  const saved = status.saved;
  const restrictable = Boolean(saved) && !status.localMode;
  const emergency = restrictable && saved && (
    <div className='space-y-2 rounded border border-red-500/30 p-3 text-sm'>
      <p className='font-medium text-red-500'>紧急停用（无需 Bridge 在线）</p>
      <div className='flex flex-wrap gap-2'>
        <button
          type='button'
          className={buttonStyles.secondarySmall}
          disabled={busy || (!saved.enabled && !saved.autoRecovery)}
          onClick={() =>
            void restrict(
              { enabled: false, autoRecovery: false },
              '已停用 Bridge 并关闭自动换源',
            )
          }
        >
          停用 Bridge
        </button>
        <button
          type='button'
          className={buttonStyles.secondarySmall}
          disabled={busy || !saved.autoRecovery}
          onClick={() =>
            void restrict({ autoRecovery: false }, '已关闭 Bridge 自动换源')
          }
        >
          关闭自动换源
        </button>
        <button
          type='button'
          className={buttonStyles.secondarySmall}
          disabled={busy || !saved.sources.length}
          onClick={() => void restrict({ clear: true }, '已清空全部批准')}
        >
          清空批准
        </button>
      </div>
      {saved.sources.length > 0 && (
        <ul className='space-y-1'>
          {saved.sources.map((source) => (
            <li key={source.id} className='flex items-center gap-2'>
              <span>{source.name}</span>
              <button
                type='button'
                className='text-xs text-red-500 underline'
                disabled={busy}
                onClick={() =>
                  void restrict(
                    { revoke: [source.id] },
                    `已撤销 ${source.name}`,
                  )
                }
              >
                撤销
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  return (
    <section className='space-y-3 rounded-lg border border-[var(--border-subtle)] p-4'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h3 className='font-medium text-[var(--ink-primary)]'>TVBox Bridge</h3>
        <button
          type='button'
          className={buttonStyles.secondarySmall}
          disabled={busy}
          onClick={() => void load()}
        >
          刷新
        </button>
      </div>
      {!status.configured ? (
        <p className='text-sm text-[var(--ink-secondary)]'>
          未部署。设置 TVBOX_BRIDGE_URL 后，插件类站点才可经隔离的 Bridge
          搜索和播放；原生 CMS 源不受影响。
          {saved && '仍保存有旧的 Bridge 批准，可在下方清理。'}
        </p>
      ) : (
        <>
          <p className='text-sm text-[var(--ink-secondary)]'>
            配置 {status.configId}，服务
            {status.health?.ready
              ? `就绪${status.health.version ? `（${status.health.version}）` : ''}`
              : `未就绪${status.health?.error ? `（${status.health.error}）` : ''}`}
            。Bridge 在线不代表站点可播，批准后仍以实际播放为准。
          </p>
          {status.localMode && (
            <p className='text-sm text-amber-500'>
              本地存储模式只能查看，批准需要数据库存储模式。
            </p>
          )}
          {(status.approval === 'stale' || status.approval === 'legacy') && (
            <p className='text-sm text-amber-500'>
              {status.approval === 'legacy'
                ? '已保存的批准缺少插件身份摘要，已停止使用。'
                : `Bridge 插件、配置或站点清单已变更（修订 ${saved?.revision} → ${status.remote?.revision}），旧批准已停止使用。`}
              请重新审阅下方站点并保存批准。
            </p>
          )}
          {status.remote && (
            <p className='text-xs text-[var(--ink-secondary)]'>
              审阅对象：修订 {status.remote.revision}，身份{' '}
              <code>{status.remote.identity.slice(0, 16)}</code>
            </p>
          )}
          {status.remoteError && (
            <p className='text-sm text-red-500'>
              读取站点失败（{status.remoteError}）
            </p>
          )}
          <div className='flex flex-wrap gap-4 text-sm'>
            <label className='flex items-center gap-2'>
              <input
                type='checkbox'
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              启用 Bridge 站点搜索与播放
            </label>
            <label className='flex items-center gap-2'>
              <input
                type='checkbox'
                checked={autoRecovery}
                onChange={(event) => setAutoRecovery(event.target.checked)}
              />
              允许参与自动换源（受 18 秒恢复预算约束）
            </label>
          </div>
          <ul className='max-h-80 space-y-1 overflow-y-auto text-sm'>
            {status.remote?.sources.map((source) => {
              const stages = status.stages?.[savedKeys.get(source.id) || ''];
              return (
                <li
                  key={source.id}
                  className='flex flex-wrap items-center gap-2'
                >
                  <label className='flex items-center gap-2'>
                    <input
                      type='checkbox'
                      disabled={Boolean(source.reason)}
                      checked={approved.has(source.id) && !source.reason}
                      onChange={(event) => {
                        const next = new Set(approved);
                        if (event.target.checked) next.add(source.id);
                        else next.delete(source.id);
                        setApproved(next);
                      }}
                    />
                    <span>{source.name}</span>
                  </label>
                  {source.is_adult && (
                    <span className='text-xs text-amber-500'>成人</span>
                  )}
                  {source.reason && (
                    <span className='text-xs text-[var(--ink-secondary)]'>
                      {source.reason}
                    </span>
                  )}
                  {stages &&
                    (['search', 'detail', 'play'] as const).map((name) =>
                      stages[name] ? (
                        <span
                          key={name}
                          className={`text-xs ${stages[name]?.ok ? 'text-emerald-500' : 'text-red-500'}`}
                          title={stages[name]?.at}
                        >
                          {stageLabel[name]}
                          {stages[name]?.ok
                            ? '通过'
                            : `失败 ${stages[name]?.code || ''}`}
                        </span>
                      ) : null,
                    )}
                </li>
              );
            })}
          </ul>
          <button
            type='button'
            className={buttonStyles.primary}
            disabled={busy || status.localMode || !status.remote}
            onClick={() => void save()}
          >
            保存批准
          </button>
        </>
      )}
      {emergency}
      {message && (
        <p className='text-sm text-[var(--ink-secondary)]'>{message}</p>
      )}
    </section>
  );
}
