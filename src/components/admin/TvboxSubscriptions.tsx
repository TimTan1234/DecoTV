'use client';

import { useEffect, useRef, useState } from 'react';

import type {
  SourcePoolSubscription,
  TvboxBridgeConfig,
} from '@/lib/admin.types';
import type { LocalEnvelope } from '@/lib/tvbox/snapshots';
import type {
  TvboxCategory,
  TvboxIssue,
  TvboxPreview,
  TvboxSite,
} from '@/lib/tvbox/types';

import { buttonStyles } from './styles';

const LOCAL_KEY = 'decotv_tvbox_subscriptions_v1';
const STATUS_KEY = 'decotv_tvbox_last_attempt';
const EMPTY = { name: '', url: '', enabled: false };
const categories: Record<TvboxCategory, string> = {
  cms: '原生 CMS',
  bridge: '插件站点',
  adapter: '待适配',
  filtered: '已过滤',
  unknown: '待确认',
};
const duplicates = {
  subscription: '订阅内重复',
  formal: '正式源已存在',
  candidate: '候选池已存在',
  waiting: '等待池已存在',
  'other-subscription': '跨订阅共享',
  cooldown: '冷却记录已存在',
};
const changes = {
  added: '新增',
  changed: '名称或地址变化',
  unchanged: '与已批准配置一致',
};
const issues: Record<string, string> = {
  http: '订阅请求失败',
  html: '返回 HTML 页面',
  format: '未知订阅格式',
  syntax: 'JSON 或 JSON5 不完整',
  empty: '配置为空',
  cycle: '多仓循环引用',
  unsafe: '目标地址不安全',
  'unsafe-child': '子仓地址不安全',
  timeout: '请求超时',
  cancelled: '请求已取消',
  limit: '超过网络资源限制',
  'site-limit': '站点数超限',
  'repository-limit': '子仓数或深度超限',
  'partial-url-change': '更换订阅地址须完整读取后才能提交',
  overloaded: '本地请求排队超时或队列已满',
  'unexpected-shrink': '站点数异常下降，保留已批准配置',
  redirect: '重定向超限或无效',
  encoding: '正文编码无效',
  network: '网络请求失败',
};
const label = (issue: TvboxIssue) =>
  [
    issue.host,
    issues[issue.code] || issue.code,
    issue.status && `HTTP ${issue.status}`,
  ]
    .filter(Boolean)
    .join(' · ');
const selectedStage = (site: TvboxSite) => site.stage === 'episodes-verified';
const pluginStatus = {
  compatible: '可接入',
  skipped: '暂不支持',
  offline: 'Bridge 未连接',
};
const connectable = (site: TvboxSite) => site.bridge?.status === 'compatible';
const field =
  'rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[var(--ink-primary)]';
const neutral = `rounded px-2 py-1 ${buttonStyles.secondary}`;
const primary = `rounded px-2 py-1 disabled:opacity-50 ${buttonStyles.primary}`;

type Draft = typeof EMPTY & {
  subscriptionId?: string;
  removeMissing?: boolean;
};
type Status = Record<string, { at: string; message: string }>;

function localData(): LocalEnvelope | null {
  const text = localStorage.getItem(LOCAL_KEY);
  return text ? JSON.parse(text) : null;
}

function host(value: string) {
  try {
    return new URL(value).host;
  } catch {
    return '';
  }
}

export default function TvboxSubscriptions({
  storageMode,
  cloud,
  bridge,
  refreshConfig,
}: {
  storageMode: 'cloud' | 'local';
  cloud: SourcePoolSubscription[];
  bridge?: TvboxBridgeConfig;
  refreshConfig: () => Promise<void>;
}) {
  const [local, setLocal] = useState<SourcePoolSubscription[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [open, setOpen] = useState(false);
  const [operation, setOperation] = useState<'refresh' | 'toggle' | 'delete'>(
    'refresh',
  );
  const [acceptPartial, setAcceptPartial] = useState(false);
  const [preview, setPreview] = useState<TvboxPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [plugins, setPlugins] = useState<string[]>([]);
  const [filter, setFilter] = useState<
    TvboxCategory | 'all' | 'duplicates' | 'unverified'
  >('all');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [lastAttempts, setLastAttempts] = useState<Status>({});
  const request = useRef<AbortController | undefined>(undefined);
  const localMode = storageMode === 'local';
  const subscriptions = localMode ? local : cloud;
  const managed = bridge?.managed;
  // Subscription sites whose Bridge source is currently approved.
  const connectedIds = new Set(
    (managed?.sites || [])
      .filter((site) =>
        bridge?.sources.some((source) => source.id === site.sourceId),
      )
      .map((site) => site.siteId),
  );

  useEffect(() => {
    const restore = () => {
      try {
        if (localMode) setLocal(localData()?.state.subscriptions || []);
        setLastAttempts(JSON.parse(sessionStorage.getItem(STATUS_KEY) || '{}'));
      } catch {
        setMessage('无法读取浏览器中的 TVBox 保存记录');
      }
    };
    restore();
    window.addEventListener('storage', restore);
    return () => window.removeEventListener('storage', restore);
  }, [localMode]);

  useEffect(() => () => request.current?.abort(), []);

  function recordFailure(id: string | undefined, error: string) {
    if (!id) return;
    const next = {
      ...lastAttempts,
      [id]: { at: new Date().toISOString(), message: error },
    };
    setLastAttempts(next);
    try {
      sessionStorage.setItem(STATUS_KEY, JSON.stringify(next));
    } catch {
      /* Optional status history. */
    }
  }

  async function post(
    action: 'preview' | 'commit',
    body: object,
    signal: AbortSignal,
  ) {
    const response = await fetch(`/api/admin/tvbox/${action}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        ...body,
        ...(localMode ? { local: localData() } : {}),
      }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data)
      throw new Error(data?.error || `请求失败（HTTP ${response.status}）`);
    return data as { preview?: TvboxPreview; local?: LocalEnvelope };
  }

  async function run(
    work: (signal: AbortSignal) => Promise<void>,
    subscriptionId?: string,
  ) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    try {
      await work(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        const text = error instanceof Error ? error.message : '操作失败';
        setMessage(text);
        recordFailure(subscriptionId, text);
      }
    } finally {
      request.current = undefined;
      setBusy(false);
    }
  }

  async function loadPreview(
    value: Draft,
    action: typeof operation = 'refresh',
  ) {
    if (request.current) return;
    setDraft(value);
    setOperation(action);
    setPreview(undefined);
    setAcceptPartial(false);
    setSelected([]);
    setPlugins([]);
    setFilter('all');
    setOpen(true);
    await run(async (signal) => {
      const data = await post(
        'preview',
        { ...value, operation: action },
        signal,
      );
      setPreview(data.preview);
      // One confirmation: every runnable plugin site starts checked, except
      // ones the owner stopped before.
      setPlugins(
        (data.preview?.sites || [])
          .filter((site) => connectable(site) && !site.bridge?.disabled)
          .map(({ id }) => id),
      );
      if (data.preview?.issues.length)
        recordFailure(
          value.subscriptionId,
          data.preview.issues.map(label).join('；'),
        );
    }, value.subscriptionId);
  }

  const eligibleCmsRows = (preview?.sites || []).filter(
    (site) => site.category === 'cms' && site.duplicate !== 'subscription',
  );
  const unverifiedCmsIds = eligibleCmsRows
    .filter((site) => !selectedStage(site))
    .map(({ id }) => id);
  const selectedRows = (preview?.sites || []).filter((site) =>
    selected.includes(site.id),
  );
  const validationIds = selectedRows
    .filter((site) => !selectedStage(site))
    .map(({ id }) => id);

  async function verifyAllCms() {
    if (!preview?.id || !eligibleCmsRows.length) return;
    const effectiveQuery = query.trim() || '流浪地球';
    if (!query.trim()) setQuery(effectiveQuery);
    const pending = unverifiedCmsIds;
    await run(async (signal) => {
      let latest = preview;
      for (let index = 0; index < pending.length; index += 8) {
        signal.throwIfAborted();
        const batch = pending.slice(index, index + 8);
        setMessage(
          `正在批量验证 CMS 协议（${Math.min(index + batch.length, pending.length)}/${pending.length}）…`,
        );
        const data = await post(
          'preview',
          {
            previewId: latest.id,
            selectedIds: batch,
            query: effectiveQuery,
          },
          signal,
        );
        if (data.preview) {
          latest = data.preview;
          setPreview(latest);
        }
      }
      const latestEligible = (latest.sites || []).filter(
        (site) => site.category === 'cms' && site.duplicate !== 'subscription',
      );
      const passedIds = latestEligible
        .filter((site) => selectedStage(site))
        .slice(0, 150)
        .map(({ id }) => id);
      setSelected(passedIds);
      const failedCount = latestEligible.length - passedIds.length;
      setMessage(
        passedIds.length
          ? `批量验证完成：通过 ${passedIds.length} 条，未通过 ${failedCount} 条，已自动勾选全部通过项。`
          : `批量验证完成：${latestEligible.length} 条均未通过（可尝试更换关键词后重试）。`,
      );
    }, draft.subscriptionId);
  }
  const counts = (preview?.sites || []).reduce(
    (totals, site) => ({
      ...totals,
      [site.category]: (totals[site.category] || 0) + 1,
      duplicates:
        (totals.duplicates || 0) +
        Number(
          site.duplicate === 'subscription' ||
            site.duplicate === 'other-subscription',
        ),
      existing:
        (totals.existing || 0) +
        Number(Boolean(site.duplicate && site.duplicate !== 'subscription')),
      unverified: (totals.unverified || 0) + Number(!selectedStage(site)),
    }),
    {} as Partial<
      Record<TvboxCategory | 'duplicates' | 'existing' | 'unverified', number>
    >,
  );

  /** Hands the confirmed plugin sites to the Bridge; returns a status line. */
  async function connectPlugins(previewId: string, signal: AbortSignal) {
    if (
      localMode ||
      !draft.enabled ||
      bridge?.enabled === false ||
      preview?.partial ||
      operation !== 'refresh' ||
      !plugins.length
    )
      return '';
    const status = await fetch('/api/admin/tvbox/bridge', {
      cache: 'no-store',
      signal,
    }).then((response) => response.json());
    if (status?.saved?.enabled === false) return '订阅已保存，Bridge 仍停用';
    const active = status?.saved?.managed;
    const replace =
      Boolean(active) && active.subscriptionId !== preview?.subscriptionId;
    if (
      replace &&
      !window.confirm(
        `当前活动插件订阅是「${active.subscriptionName}」。新站接入成功后原插件站点会停用，继续？`,
      )
    )
      return '订阅已保存，插件站点未接入（保留原活动插件订阅）。';
    const response = await fetch('/api/admin/tvbox/bridge/connect', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        previewId,
        selectedIds: plugins,
        adminVersion: status?.adminVersion ?? '',
        ...(replace && { replace: true }),
      }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok)
      return `订阅已保存，但插件站点接入失败：${data?.error || `HTTP ${response.status}`}`;
    return `正在接入 ${plugins.length} 个插件站点，Bridge 需要重启插件运行环境（约 1～3 分钟），完成后在下方 Bridge 面板显示“已接入”。`;
  }

  async function commit() {
    if (!preview?.id) return;
    const previewId = preview.id;
    await run(async (signal) => {
      const save = async () => {
        const before = localMode ? localData() : null;
        const data = await post(
          'commit',
          { previewId: preview.id, selectedIds: selected, acceptPartial },
          signal,
        );
        if (localMode && data.local) {
          signal.throwIfAborted();
          const current = localData();
          if (
            current?.signature !== before?.signature ||
            current?.state.revision !== before?.state.revision
          )
            throw new Error('本地配置已变更，请重新预览');
          const revision = current?.state.revision ?? 0;
          if (
            data.local.state.revision !== revision + 1 &&
            data.local.signature !== current?.signature
          )
            throw new Error('服务器返回的本地配置版本无效，请重新预览');
          if (data.local.signature !== current?.signature)
            localStorage.setItem(LOCAL_KEY, JSON.stringify(data.local));
          setLocal(data.local.state.subscriptions);
        } else if (localMode) {
          throw new Error('服务器未返回本地配置保存凭证');
        }
      };
      if (localMode) {
        if (!navigator.locks)
          throw new Error(
            '当前浏览器不支持本地订阅并发锁，请使用支持 Web Locks 的浏览器及安全上下文',
          );
        await navigator.locks.request(LOCAL_KEY, { signal }, save);
      } else {
        await save();
      }
      const next = { ...lastAttempts };
      delete next[preview.subscriptionId];
      setLastAttempts(next);
      try {
        sessionStorage.setItem(STATUS_KEY, JSON.stringify(next));
      } catch {
        /* Optional status history. */
      }
      const pluginMessage = await connectPlugins(previewId, signal).catch(
        () => '订阅已保存，插件接入结果待确认，请刷新 Bridge 面板。',
      );
      if (!localMode) await refreshConfig();
      setPreview(undefined);
      setSelected([]);
      setPlugins([]);
      setOpen(false);
      setMessage(
        [
          operation === 'delete'
            ? '已删除订阅'
            : '已保存订阅。导入仅登记候选，实际播放待验证。',
          pluginMessage,
        ]
          .filter(Boolean)
          .join(' '),
      );
    }, draft.subscriptionId);
  }

  function edit(value: Draft) {
    setDraft(value);
    setOpen(true);
    setOperation('refresh');
    setPreview(undefined);
    setAcceptPartial(false);
    setSelected([]);
    setMessage('');
  }

  return (
    <details className='rounded-lg border border-[var(--border-subtle)] p-3 text-sm text-[var(--ink-primary)]'>
      <summary className='cursor-pointer font-medium'>TVBox 订阅</summary>
      <div className='mt-3 space-y-3'>
        <p className='text-xs text-[var(--ink-secondary)]'>
          {localMode
            ? '本地模式仅将订阅与批准记录保存到本浏览器，服务端候选池需要数据库存储。'
            : '确认导入后登记到现有候选池。实际播放证据满足准入前不会晋升。'}
        </p>
        {subscriptions.map((sub) => {
          const attempt = lastAttempts[sub.subscriptionId || ''];
          return (
            <div
              key={sub.subscriptionId}
              className='flex flex-wrap items-center gap-2 rounded border border-[var(--border-subtle)] p-2'
            >
              <div className='min-w-32 flex-1'>
                <div className='break-words'>
                  {sub.name} · {host(sub.url)} · {sub.enabled ? '启用' : '禁用'}
                </div>
                <p className='text-xs text-[var(--ink-secondary)]'>
                  {sub.lastPartialAt && (
                    <span>
                      最近部分导入{' '}
                      {new Date(sub.lastPartialAt).toLocaleString()} ·{' '}
                    </span>
                  )}
                  {sub.lastSuccessAt
                    ? `上次同步成功 ${new Date(sub.lastSuccessAt).toLocaleString()} · 已批准 ${sub.lastListing?.length || 0} 条`
                    : '尚未完成同步'}
                </p>
                {managed && managed.subscriptionId === sub.subscriptionId && (
                  <p className='text-xs text-[var(--ink-secondary)]'>
                    插件订阅 ·{' '}
                    {managed.state === 'applying'
                      ? '插件站点接入中'
                      : managed.state === 'failed'
                        ? '插件站点接入失败，详见 Bridge 面板'
                        : `已保存插件批准 ${connectedIds.size} 个，运行状态见 Bridge 面板${bridge?.enabled ? '' : '（Bridge 已停用）'}`}
                  </p>
                )}
                {attempt && (
                  <p className='text-xs text-red-500'>
                    {new Date(attempt.at).toLocaleString()} · {attempt.message}
                  </p>
                )}
              </div>
              <button
                disabled={busy}
                className={neutral}
                onClick={() =>
                  edit({
                    name: sub.name,
                    url: sub.url,
                    enabled: sub.enabled,
                    subscriptionId: sub.subscriptionId,
                  })
                }
              >
                编辑
              </button>
              <button
                disabled={busy}
                className={neutral}
                onClick={() =>
                  void loadPreview({
                    name: sub.name,
                    url: sub.url,
                    enabled: sub.enabled,
                    subscriptionId: sub.subscriptionId,
                  })
                }
              >
                刷新预览
              </button>
              <button
                disabled={busy}
                className={neutral}
                onClick={() =>
                  void loadPreview(
                    {
                      name: sub.name,
                      url: sub.url,
                      enabled: !sub.enabled,
                      subscriptionId: sub.subscriptionId,
                    },
                    'toggle',
                  )
                }
              >
                {sub.enabled ? '禁用' : '启用'}
              </button>
              <button
                disabled={busy}
                className='px-2 py-1 text-red-500'
                onClick={() =>
                  void loadPreview(
                    {
                      name: sub.name,
                      url: sub.url,
                      enabled: sub.enabled,
                      subscriptionId: sub.subscriptionId,
                    },
                    'delete',
                  )
                }
              >
                删除
              </button>
            </div>
          );
        })}
        <button disabled={busy} className={neutral} onClick={() => edit(EMPTY)}>
          添加订阅
        </button>
        {open && operation === 'refresh' && (
          <form
            className='flex flex-wrap items-center gap-2'
            onSubmit={(event) => {
              event.preventDefault();
              void loadPreview(draft);
            }}
          >
            <input
              className={field}
              aria-label='TVBox 订阅名称'
              value={draft.name}
              maxLength={100}
              required
              disabled={busy}
              onChange={(event) => {
                setDraft({ ...draft, name: event.target.value });
                setPreview(undefined);
              }}
            />
            <input
              className={`${field} min-w-0 flex-1 basis-48`}
              type='url'
              aria-label='TVBox 订阅地址'
              value={draft.url}
              maxLength={2048}
              required
              disabled={busy}
              onChange={(event) => {
                setDraft({ ...draft, url: event.target.value });
                setPreview(undefined);
              }}
            />
            <label>
              <input
                type='checkbox'
                checked={draft.enabled}
                disabled={busy}
                onChange={(event) => {
                  setDraft({ ...draft, enabled: event.target.checked });
                  setPreview(undefined);
                }}
              />{' '}
              启用订阅（未启用时仅保存，不接入插件）
              {bridge?.enabled === false &&
                ' · Bridge 已停用，请先在下方面板启用'}
            </label>
            {draft.subscriptionId && (
              <label>
                <input
                  type='checkbox'
                  checked={draft.removeMissing || false}
                  disabled={busy}
                  onChange={(event) => {
                    setDraft({ ...draft, removeMissing: event.target.checked });
                    setPreview(undefined);
                  }}
                />{' '}
                确认移除本次已消失的绑定
              </label>
            )}
            <button className={primary} disabled={busy} type='submit'>
              解析预览
            </button>
          </form>
        )}
        {busy && (
          <button className={neutral} onClick={() => request.current?.abort()}>
            取消请求
          </button>
        )}
        {message && (
          <p role='status' className='break-words'>
            {message}
          </p>
        )}
        {preview && operation === 'refresh' && (
          <div className='space-y-2'>
            {preview.issues.length > 0 && !preview.sites.length ? (
              <p>站点数量未知</p>
            ) : (
              <p>
                {preview.issues.length > 0 ? '已读取部分站点' : '发现'}{' '}
                {preview.sites.length} 条 · 原生 CMS {counts.cms || 0} · 已存在{' '}
                {counts.existing || 0} · 重复 {counts.duplicates || 0} ·
                插件站点 {counts.bridge || 0}（当前 Bridge 可接入{' '}
                {preview.sites.filter(connectable).length}） · 待适配{' '}
                {counts.adapter || 0} · 已过滤 {counts.filtered || 0} · CMS
                未验证 {counts.unverified || 0}
              </p>
            )}
            {preview.partial && (
              <label className='flex items-center gap-2'>
                <input
                  type='checkbox'
                  checked={acceptPartial}
                  onChange={(event) => setAcceptPartial(event.target.checked)}
                />
                仅导入读取成功的部分，保留未读仓库原有绑定及上次完整同步记录
              </label>
            )}
            {preview.issues.map((issue, index) => (
              <p key={index} className='text-red-500'>
                解析失败 · {label(issue)}
              </p>
            ))}
            {preview.removed.length > 0 && (
              <p className='break-words'>
                本次不再识别的已批准条目（{preview.removed.length}） ·{' '}
                {preview.removed.join('、')}
              </p>
            )}
            {preview.sites.length > 0 && (
              <label className='flex items-center gap-2'>
                分类{' '}
                <select
                  className={field}
                  value={filter}
                  onChange={(event) =>
                    setFilter(event.target.value as typeof filter)
                  }
                >
                  <option value='all'>全部</option>
                  {Object.entries(categories).map(([key, title]) => (
                    <option key={key} value={key}>
                      {title}
                    </option>
                  ))}
                  <option value='duplicates'>已存在或重复</option>
                  <option value='unverified'>未验证</option>
                </select>
              </label>
            )}
            <ul className='max-h-80 space-y-1 overflow-auto'>
              {preview.sites
                .filter(
                  (row) =>
                    filter === 'all' ||
                    filter === row.category ||
                    (filter === 'duplicates' && row.duplicate) ||
                    (filter === 'unverified' && !selectedStage(row)),
                )
                .map((row) => (
                  <li
                    className='border-b border-[var(--border-subtle)] pb-1'
                    key={row.id}
                  >
                    <label className='flex items-start gap-2'>
                      {connectable(row) && preview.id && !localMode && (
                        <input
                          type='checkbox'
                          aria-label={`接入插件站点 ${row.name}`}
                          checked={
                            draft.enabled &&
                            bridge?.enabled !== false &&
                            !preview.partial &&
                            plugins.includes(row.id)
                          }
                          disabled={
                            busy ||
                            !draft.enabled ||
                            bridge?.enabled === false ||
                            preview.partial
                          }
                          onChange={(event) =>
                            setPlugins(
                              event.target.checked
                                ? [...plugins, row.id]
                                : plugins.filter((id) => id !== row.id),
                            )
                          }
                        />
                      )}
                      {row.category === 'cms' &&
                        row.duplicate !== 'subscription' &&
                        preview.id && (
                          <input
                            type='checkbox'
                            checked={selected.includes(row.id)}
                            disabled={busy}
                            onChange={(event) =>
                              setSelected(
                                event.target.checked
                                  ? [...selected, row.id]
                                  : selected.filter((id) => id !== row.id),
                              )
                            }
                          />
                        )}
                      <span className='break-words'>
                        {row.name} · {categories[row.category]}
                        {row.bridge &&
                          ` · ${
                            row.bridge.disabled && !plugins.includes(row.id)
                              ? '已停用'
                              : managed?.subscriptionId ===
                                    preview.subscriptionId &&
                                  connectedIds.has(row.id)
                                ? '已接入'
                                : pluginStatus[row.bridge.status]
                          }`}
                        {row.host && ` · ${row.host}`}
                        {row.duplicate && ` · ${duplicates[row.duplicate]}`}
                        {row.change && ` · ${changes[row.change]}`}
                        <span className='block text-xs text-[var(--ink-secondary)]'>
                          {row.bridge?.reason || row.reason}
                        </span>
                      </span>
                    </label>
                  </li>
                ))}
            </ul>
            {preview.id &&
              (validationIds.length > 0 || unverifiedCmsIds.length > 0) && (
                <form
                  className='flex flex-wrap gap-2'
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!validationIds.length) {
                      void verifyAllCms();
                      return;
                    }
                    void run(async (signal) => {
                      const data = await post(
                        'preview',
                        {
                          previewId: preview.id,
                          selectedIds: validationIds,
                          query,
                        },
                        signal,
                      );
                      setPreview(data.preview);
                    }, draft.subscriptionId);
                  }}
                >
                  <input
                    className={field}
                    aria-label='CMS 验证关键词'
                    placeholder='影片名关键词（留空默认「流浪地球」）'
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    maxLength={80}
                    required={validationIds.length > 0}
                  />
                  {validationIds.length > 0 && (
                    <button
                      type='submit'
                      className={neutral}
                      disabled={busy || validationIds.length > 8}
                    >
                      验证所选（每次最多 8 条）
                    </button>
                  )}
                  {unverifiedCmsIds.length > 0 && (
                    <button
                      type='button'
                      className={neutral}
                      disabled={busy}
                      onClick={() => void verifyAllCms()}
                    >
                      一键验证全部并勾选通过项（{unverifiedCmsIds.length} 条）
                    </button>
                  )}
                </form>
              )}
          </div>
        )}
        {preview?.id && operation !== 'refresh' && (
          <p>
            {operation === 'delete'
              ? `删除「${draft.name}」及其订阅绑定？`
              : `${draft.enabled ? '启用' : '禁用'}「${draft.name}」？`}
          </p>
        )}
        {preview?.id && (
          <button
            className={primary}
            disabled={
              busy ||
              validationIds.length > 0 ||
              selected.length > 150 ||
              Boolean(preview.partial && (!acceptPartial || !selected.length))
            }
            onClick={() => void commit()}
          >
            {operation === 'delete'
              ? '确认删除'
              : operation === 'toggle'
                ? '确认修改'
                : !draft.enabled
                  ? '仅保存（停用订阅）'
                  : selected.length || plugins.length
                    ? `启用并导入（CMS ${selected.length} 条 · 插件站点 ${localMode || bridge?.enabled === false || preview?.partial ? 0 : plugins.length} 个）`
                    : '仅保存订阅'}
          </button>
        )}
        {open && !busy && (
          <button
            className={neutral}
            onClick={() => {
              setOpen(false);
              setPreview(undefined);
              setSelected([]);
              setPlugins([]);
            }}
          >
            关闭预览
          </button>
        )}
      </div>
    </details>
  );
}
