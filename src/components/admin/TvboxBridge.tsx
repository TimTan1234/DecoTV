'use client';

import { useCallback, useEffect, useState } from 'react';

import type { TvboxBridgeConfig } from '@/lib/admin.types';
import { isTvboxFirstClient } from '@/lib/tvbox/search-mode';

import { buttonStyles } from './styles';

const endpoint = '/api/admin/tvbox/bridge';

type Stage = { ok: boolean; at: string; code?: string };
type StageName = 'search' | 'detail' | 'play' | 'played';
type Status = {
  configured: boolean;
  configId?: string;
  localMode?: boolean;
  saved: TvboxBridgeConfig | null;
  adminVersion?: string;
  approval?: 'none' | 'legacy' | 'pending' | 'unverified' | 'current' | 'stale';
  health?: { ready: boolean; version?: string; error?: string };
  remote?: {
    configId: string;
    revision: number;
    identity: string;
    plugin?: { sha256: string };
    managed?: { enabled: boolean; active: boolean; fingerprint?: string };
    sources: {
      id: string;
      name: string;
      reason?: string;
      reasonCode?: string;
      upstreamKey?: string;
      is_adult?: boolean;
    }[];
  };
  supplement?: {
    name: string;
    key?: string;
    status: 'disabled' | 'ready' | 'unavailable';
  };
  remoteError?: string;
  applying?: boolean;
  managedError?: string;
  pluginChanged?: boolean;
  stages?: Record<string, Partial<Record<StageName, Stage>>>;
  error?: string;
};

const stageLabel = {
  search: '搜索',
  detail: '详情',
  play: '解析',
  played: '实播',
} as const;
const time = (at?: string) => (at ? new Date(at).toLocaleString() : '');

function Evidence({ stages }: { stages?: Partial<Record<StageName, Stage>> }) {
  if (!stages) return <span className='text-xs'>实播待验证</span>;
  return (
    <>
      {!stages.played && <span className='text-xs'>实播待验证</span>}
      {(['search', 'detail', 'play', 'played'] as const).map((name) =>
        stages[name] ? (
          <span
            key={name}
            className={`text-xs ${stages[name]?.ok ? 'text-emerald-500' : 'text-red-500'}`}
            title={time(stages[name]?.at)}
          >
            {stageLabel[name]}
            {stages[name]?.ok ? '通过' : '失败'}
            {name === 'played' && time(stages[name]?.at)}
          </span>
        ) : null,
      )}
    </>
  );
}

export default function TvboxBridge({
  refreshConfig,
  version,
}: {
  version?: string;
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
  }, [load, version]);

  // While a confirmed subscription is being applied, follow its progress.
  const applying = Boolean(status?.applying) || Boolean(status?.saved?.pending);
  useEffect(() => {
    if (!applying || busy) return;
    const timer = setTimeout(() => void load(), 5000);
    return () => clearTimeout(timer);
  }, [applying, busy, load]);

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
          disabled={busy || (!saved.sources.length && !saved.pending)}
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
          搜索和播放。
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
          {isTvboxFirstClient() && (
            <p className='text-sm text-[var(--ink-secondary)]'>
              优先搜索已批准的 TVBox
              站点。找不到匹配影片、缺集或无法播放时，再按质量选用最多 5 个 CMS
              源。
              {!saved?.autoRecovery &&
                '当前未允许自动选源，播放页只能手动选用 TVBox。'}
            </p>
          )}
          {status.supplement && (
            <div className='space-y-1 rounded border border-[var(--border-subtle)] p-3 text-sm'>
              <div className='flex flex-wrap items-center gap-2'>
                <span className='font-medium'>{status.supplement.name}</span>
                <span
                  className={
                    status.supplement.status === 'ready'
                      ? 'text-emerald-500'
                      : 'text-amber-500'
                  }
                >
                  {status.supplement.status === 'disabled'
                    ? '已随 Bridge 停用'
                    : status.supplement.status === 'ready'
                      ? '独立 Bridge 已就绪'
                      : '暂不可用，主线路照常搜索'}
                </span>
                {status.supplement.key && (
                  <Evidence stages={status.stages?.[status.supplement.key]} />
                )}
              </div>
              <p className='text-[var(--ink-secondary)]'>
                仅补充剧集，由服务器单独配置。自动选源跟随 Bridge
                设置，刷新主订阅不会替换此源。
              </p>
            </div>
          )}
          {status.localMode && (
            <p className='text-sm text-amber-500'>
              本地存储模式只能查看，批准需要数据库存储模式。
            </p>
          )}
          {saved?.pending && (
            <p>正在核对插件订阅「{saved.pending.subscriptionName}」</p>
          )}
          {status.managedError && (
            <p className='text-sm text-amber-500'>{status.managedError}</p>
          )}
          {saved?.managed && (
            <div className='space-y-2 rounded border border-[var(--border-subtle)] p-3 text-sm'>
              <p>
                插件订阅「{saved.managed.subscriptionName}」 ·{' '}
                {applying ? (
                  <span className='text-amber-500'>切换中，旧批准待核实</span>
                ) : saved.managed.state === 'failed' ? (
                  <span className='text-red-500'>
                    接入失败：{status.managedError || '未知原因'}
                    。请重新检查或停用 Bridge。
                  </span>
                ) : (
                  <span>
                    {status.approval === 'current' && status.health?.ready
                      ? '已接入'
                      : '已保存批准，待核实'}{' '}
                    {saved.sources.length} 个站点
                    {saved.enabled ? '' : '（Bridge 已停用）'}
                  </span>
                )}
              </p>
              {status.pluginChanged && (
                <p className='text-amber-500'>
                  Bridge 的插件已变化，原批准已停止使用。请在 TVBox
                  订阅中重新预览并确认。
                </p>
              )}
              <ul className='space-y-1'>
                {saved.managed.sites.map((site) => {
                  const source = saved.sources.find(
                    (item) => item.id === site.sourceId,
                  );
                  const remote = status.remote?.sources.find(
                    (item) => item.id === site.sourceId,
                  );
                  const state = !status.health?.ready
                    ? ['Bridge 未连接', status.health?.error || '']
                    : applying
                      ? ['待确认', '正在应用配置']
                      : !saved.enabled
                        ? ['已停用', 'Bridge 已停用']
                        : source && status.approval === 'current'
                          ? ['已接入', '']
                          : ['未接入', remote?.reason || '运行时未注册该站点'];
                  return (
                    <li
                      key={site.siteId}
                      className='flex flex-wrap items-center gap-2'
                    >
                      <span>{site.name}</span>
                      <span
                        className={`text-xs ${state[0] === '已接入' ? 'text-emerald-500' : 'text-[var(--ink-secondary)]'}`}
                      >
                        {state[0]}
                        {state[1] && ` · ${state[1]}`}
                      </span>
                      {source && (
                        <Evidence stages={status.stages?.[source.key]} />
                      )}
                    </li>
                  );
                })}
              </ul>
              <p className='text-xs text-[var(--ink-secondary)]'>
                “实播通过”来自播放器连续两次上报播放时间推进且有效帧增加；搜索、详情或解析通过不代表能播放。
              </p>
            </div>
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
          <details open={!saved?.managed} className='space-y-2'>
            <summary className='cursor-pointer text-sm'>
              {saved?.managed
                ? '高级：手动审阅 Bridge 站点'
                : '审阅 Bridge 站点'}
            </summary>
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
                允许自动选源和故障换源（恢复限时 18 秒）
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
                    {stages && <Evidence stages={stages} />}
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
          </details>
          <details className='text-xs text-[var(--ink-secondary)]'>
            <summary className='cursor-pointer'>技术诊断</summary>
            <ul className='mt-1 space-y-0.5 break-all'>
              <li>配置 ID：{status.configId}</li>
              <li>
                批准状态：{status.approval}；修订 {saved?.revision ?? '-'} /
                Bridge {status.remote?.revision ?? '-'}
              </li>
              <li>批准身份：{saved?.identity || '-'}</li>
              <li>Bridge 身份：{status.remote?.identity || '-'}</li>
              <li>插件 SHA-256：{status.remote?.plugin?.sha256 || '-'}</li>
              {saved?.managed && (
                <>
                  <li>已确认插件：{saved.managed.pluginSha256}</li>
                  <li>
                    请求指纹：{saved.managed.fingerprint}（Bridge：
                    {status.remote?.managed?.fingerprint || '-'}）
                  </li>
                  <li>
                    运行时站点：
                    {saved.managed.sites
                      .map((site) => site.sourceId)
                      .join('、')}
                  </li>
                </>
              )}
              {status.remoteError && <li>读取错误：{status.remoteError}</li>}
            </ul>
          </details>
        </>
      )}
      {emergency}
      {message && (
        <p className='text-sm text-[var(--ink-secondary)]'>{message}</p>
      )}
    </section>
  );
}
