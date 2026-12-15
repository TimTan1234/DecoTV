import { type NextRequest, NextResponse } from 'next/server';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

import { BridgeError, bridgeSettings, planBridgeConfig } from './bridge-client';
import {
  bridgeApprovalChanged,
  managedApplyRunning,
  startManagedApply,
} from './bridge-managed';
import { CMS_VALIDATION_LIMIT, verifyCms } from './cms';
import {
  inspectSubscription,
  type ParsedSite,
  publicAddress,
  record,
  sha256,
} from './parser';
import { applyTvboxSubscription, tvboxInventory } from './pool';
import {
  type Draft,
  type LocalEnvelope,
  type LocalState,
  MAX_APPROVED,
  MAX_SUBSCRIPTIONS,
  selectionFingerprint,
  TvboxRequestError,
  tvboxSnapshots,
} from './snapshots';
import type { TvboxBridgePlan, TvboxPreview, TvboxSite } from './types';
import type { SourcePoolSubscription, TvboxBridgeConfig } from '../admin.types';
import { persistAdminConfigMutation } from '../admin-config-mutation';
import { getAuthInfoFromCookie, verifyApiAuth } from '../auth';
import { getConfig } from '../config';
import { getEffectiveRequestOrigin } from '../request-protocol';
import { endpointId } from '../source-pool-model';

const SESSION = 'decotv-tvbox-session';
const NO_STORE = { 'Cache-Control': 'no-store' };
const outgoing = (data: object, status = 200) =>
  NextResponse.json(data, { status, headers: NO_STORE });
const invalid = (message: string) =>
  new TvboxRequestError('input', 400, message);
const conflict = () =>
  new TvboxRequestError('conflict', 409, '配置已变更，请刷新后重新预览');

function equal(a: string, b: string) {
  return (
    a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}

function sign(domain: string, value: string, key: string) {
  return createHmac('sha256', key)
    .update(domain)
    .update('\0')
    .update(value)
    .digest('hex');
}

function localState(value: unknown, password: string): LocalState {
  if (value === undefined || value === null)
    return { revision: 0, subscriptions: [] };
  const envelope = record(value);
  const signature = envelope?.signature;
  if (
    !envelope ||
    !record(envelope.state) ||
    typeof signature !== 'string' ||
    !/^[\da-f]{64}$/.test(signature) ||
    !equal(
      sign('tvbox-local-v1', JSON.stringify(envelope?.state), password),
      signature,
    )
  )
    throw invalid('本地订阅签名无效，无法验证原配置');
  return envelope.state as LocalState;
}

export async function readInput(request: NextRequest) {
  const reader = request.body?.getReader();
  if (!reader) throw invalid('缺少请求内容');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      request.signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 1024 * 1024) throw invalid('请求内容过大');
      chunks.push(value);
    }
    const result = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (!result) throw invalid('缺少请求对象');
    return result;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function actorOf(
  auth: ReturnType<typeof verifyApiAuth>,
  request: NextRequest,
  session: string,
) {
  return sha256(
    JSON.stringify([
      auth.isLocalMode,
      auth.username,
      request.cookies.get('auth')?.value,
      session,
    ]),
  );
}

export const MAX_PLUGIN_SITES = 100;

/**
 * Asks the Bridge which plugin sites of a subscription it can run. Only data
 * is exchanged; no plugin executes. Definitions (raw key, ext, plugin MD5)
 * stay server-side in the snapshot; the preview only gets a verdict.
 */
async function planPluginSites(
  sites: ParsedSite[],
  saved: TvboxBridgeConfig | undefined,
  subscriptionId: string,
  signal: AbortSignal,
) {
  const rows = new Map<string, TvboxBridgePlan>();
  const plugins = new Map<string, Record<string, unknown>>();
  const candidates = sites.filter((site) => site.category === 'bridge');
  const revoked = new Set(
    saved?.managed?.subscriptionId === subscriptionId
      ? saved.managed.revoked || []
      : (saved?.revokedBySubscription?.[subscriptionId] ?? []),
  );
  let pluginSha256: string | undefined;
  const runnable: ParsedSite[] = [];
  for (const site of candidates) {
    if (site.runtime !== 'csp')
      rows.set(site.id, {
        status: 'skipped',
        reason:
          site.runtime === 'js'
            ? 'JS 站点需要独立运行时，暂不支持'
            : site.runtime === 'py'
              ? 'Python 站点暂不支持'
              : '不是 csp_ 插件站点，暂不支持',
      });
    else if (site.duplicate === 'subscription')
      rows.set(site.id, { status: 'skipped', reason: '订阅内重复条目' });
    else if (runnable.length >= MAX_PLUGIN_SITES)
      rows.set(site.id, {
        status: 'skipped',
        reason: `超过单次接入上限（${MAX_PLUGIN_SITES}）`,
      });
    else runnable.push(site);
  }
  if (!runnable.length) return { rows, plugins, pluginSha256 };
  if (!bridgeSettings()) {
    for (const site of runnable)
      rows.set(site.id, { status: 'offline', reason: '未部署 Bridge' });
    return { rows, plugins, pluginSha256 };
  }
  const payload = runnable.map((site) => ({
    upstreamKey: site.key,
    name: site.name,
    api: site.cspApi,
    type: site.type,
    searchable: site.searchable === false ? 0 : 1,
    ext: site.ext ?? '',
    ...(site.jar && { jar: site.jar }),
    pluginMd5: site.pluginMd5,
  }));
  try {
    const plan = await planBridgeConfig(
      payload,
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    );
    pluginSha256 = plan.pluginSha256;
    runnable.forEach((site, index) => {
      const verdict = plan.sites[index];
      if (verdict?.upstreamKey !== site.key)
        rows.set(site.id, { status: 'skipped', reason: 'Bridge 未返回判定' });
      else if (verdict.status === 'ok') {
        rows.set(site.id, {
          status: 'compatible',
          ...(revoked.has(site.id) && { disabled: true }),
        });
        plugins.set(site.id, payload[index]);
      } else
        rows.set(site.id, {
          status: 'skipped',
          reason: verdict.reason || '当前 Bridge 无法运行',
        });
    });
  } catch (error) {
    if (signal.aborted) throw error;
    const reason =
      error instanceof BridgeError && error.code === 'managed-disabled'
        ? 'Bridge 未启用订阅托管，请按部署文档升级 Bridge'
        : 'Bridge 未连接或暂时不可用';
    for (const site of runnable)
      rows.set(site.id, { status: 'offline', reason });
  }
  return { rows, plugins, pluginSha256 };
}

function ids(value: unknown, max: number): string[] {
  if (
    !Array.isArray(value) ||
    value.length > max ||
    value.some(
      (id) =>
        typeof id !== 'string' ||
        !/^tvb_[a-f0-9]{64}(?:_[a-f0-9]{64}(?:_\d+)?)?$/.test(id),
    )
  )
    throw invalid('站点选择无效或超过数量限制');
  return [...new Set(value)];
}

function summarize(
  input: Awaited<ReturnType<typeof inspectSubscription>>,
  previous: SourcePoolSubscription | undefined,
  inventory: ReturnType<typeof tvboxInventory>,
  subscriptionId: string,
) {
  const old = new Map(
    (previous?.lastListing || []).map((site) => [site.key, site]),
  );
  const seen = new Set<string>();
  const discovered = new Set<string>();
  const endpointInventory = new Map<string, (typeof inventory)[number]>();
  for (const item of inventory) {
    const identity = endpointId(item.source.api, true);
    if (!endpointInventory.has(identity)) endpointInventory.set(identity, item);
  }
  const eligible = new Map<
    string,
    { key: string; api: string; name: string }
  >();
  const sites: TvboxSite[] = input.sites.map(
    ({
      api,
      id,
      name,
      type,
      category,
      reason,
      stage,
      host,
      dependencies,
      duplicate,
      searchable,
      quickSearch,
    }) => {
      // Raw keys, URLs and ext are server-only.
      const row: TvboxSite = {
        id,
        key: id,
        name,
        type,
        category,
        reason,
        stage,
        host,
        dependencies,
        duplicate,
        searchable,
        quickSearch,
      };
      if (category !== 'cms' || !api) return row;
      discovered.add(id);
      const address = endpointId(api, true);
      const prior = old.get(id);
      row.change = prior
        ? prior.api === api && prior.name === name
          ? 'unchanged'
          : 'changed'
        : 'added';
      if (seen.has(address) || duplicate === 'subscription') {
        row.duplicate = 'subscription';
        return row;
      }
      seen.add(address);
      const existing = endpointInventory.get(address);
      if (existing) {
        const owners = existing.source.sources || [];
        row.duplicate = owners.some(
          (owner) => owner.subscriptionId !== subscriptionId,
        )
          ? 'other-subscription'
          : existing.location;
      }
      eligible.set(id, { key: id, name, api });
      return row;
    },
  );
  const removed = [...old.values()]
    .filter((site) => !discovered.has(site.key))
    .map((site) => site.name);
  return {
    preview: {
      subscriptionId,
      digest: input.digest,
      sites,
      issues: input.issues,
      removed,
    },
    eligible,
  };
}

export function authorizeTvboxOwner(request: NextRequest) {
  const origin = request.headers.get('origin');
  if (
    request.headers.get('sec-fetch-site') === 'cross-site' ||
    (origin &&
      origin !== new URL(request.url).origin &&
      origin !== getEffectiveRequestOrigin(request))
  )
    throw new TvboxRequestError('permission', 403, '只接受同源请求');
  const auth = verifyApiAuth(request);
  const login = getAuthInfoFromCookie(request);
  const password = process.env.PASSWORD;
  if (
    !auth.isValid ||
    !auth.isOwner ||
    !password ||
    !login ||
    (auth.isLocalMode
      ? login.password !== password
      : !login.username ||
        login.username !== process.env.USERNAME ||
        !login.signature ||
        !/^[\da-f]{64}$/i.test(login.signature) ||
        !equal(
          signOwner(login.username, password),
          login.signature.toLowerCase(),
        ))
  ) {
    throw new TvboxRequestError(
      'permission',
      403,
      'TVBox 需要已登录的站长，且服务端须配置 PASSWORD',
    );
  }
  return { auth, password };
}

export async function handleTvbox(
  request: NextRequest,
  action: 'preview' | 'commit',
) {
  try {
    const { auth, password } = authorizeTvboxOwner(request);
    const body = await readInput(request).catch((error) => {
      if (error instanceof TvboxRequestError) throw error;
      throw invalid('请求内容不是有效 JSON');
    });
    if (
      action === 'commit' &&
      Object.keys(body).some(
        (key) =>
          !['previewId', 'selectedIds', 'local', 'acceptPartial'].includes(key),
      )
    )
      throw invalid('提交只接受预览标识和所选站点');
    const existingSession = request.cookies.get(SESSION)?.value;
    const hasSession = Boolean(
      existingSession && /^[\da-f-]{36}$/.test(existingSession),
    );
    const session =
      existingSession && hasSession ? existingSession : randomUUID();
    const actor = actorOf(auth, request, session);
    const local = auth.isLocalMode
      ? localState(body.local, password)
      : undefined;
    const localSignature = local
      ? (record(body.local)?.signature as string | undefined)
      : undefined;
    const config = local ? undefined : await getConfig();
    const revision = local?.revision ?? config?.configRevision ?? 0;
    const subscriptions =
      local?.subscriptions ?? config?.SourcePoolConfig?.subscriptions ?? [];
    const current = (id: string) =>
      subscriptions.find((sub) => sub.subscriptionId === id);
    const reply = (data: object) => {
      const response = outgoing(data);
      if (!hasSession)
        response.cookies.set(SESSION, session, {
          httpOnly: true,
          sameSite: 'strict',
          secure:
            getEffectiveRequestOrigin(request)?.startsWith('https://') ??
            request.nextUrl.protocol === 'https:',
          path: '/api/admin/tvbox',
        });
      return response;
    };
    if (action === 'preview' && body.previewId === undefined) {
      const operation = body.operation ?? 'refresh';
      if (
        operation !== 'refresh' &&
        operation !== 'toggle' &&
        operation !== 'delete'
      )
        throw invalid('未知订阅操作');
      const requested = body.subscriptionId;
      if (
        requested !== undefined &&
        (typeof requested !== 'string' ||
          !/^tvbox_[\da-f-]{36}$/.test(requested))
      )
        throw invalid('订阅标识无效');
      const subscriptionId =
        typeof requested === 'string' ? requested : `tvbox_${randomUUID()}`;
      const previous = current(subscriptionId);
      if (
        (requested !== undefined && previous?.format !== 'tvbox') ||
        (operation !== 'refresh' && !previous)
      )
        throw conflict();
      if (
        !previous &&
        subscriptions.filter((sub) => sub.format === 'tvbox').length >=
          MAX_SUBSCRIPTIONS
      )
        throw invalid('TVBox 订阅已达到数量上限');
      const url =
        operation === 'refresh'
          ? publicAddress(body.url ?? previous?.url)
          : previous?.url;
      const name =
        operation === 'refresh' && typeof body.name === 'string'
          ? body.name.trim()
          : previous?.name;
      if (!url || !name || name.length > 100)
        throw invalid('填写订阅名称和公开 HTTP(S) 地址');
      const draft: Draft = {
        operation,
        subscriptionId,
        url,
        name,
        enabled:
          typeof body.enabled === 'boolean'
            ? body.enabled
            : (previous?.enabled ?? false),
        removeMissing: body.removeMissing === true,
      };
      let preview: TvboxPreview = {
        subscriptionId,
        digest: previous?.contentDigest || '',
        sites: [],
        issues: [],
        removed: [],
      };
      let eligible = new Map<
        string,
        { key: string; api: string; name: string }
      >();
      let pluginSha256: string | undefined;
      let plugins: Map<string, Record<string, unknown>> | undefined;
      if (operation === 'refresh') {
        const parsed = await tvboxSnapshots.network(() =>
          inspectSubscription(url, { signal: request.signal }),
        );
        ({ preview, eligible } = summarize(
          parsed,
          previous,
          config ? tvboxInventory(config) : localInventory(subscriptions),
          subscriptionId,
        ));
        // Plugin sites: classification only; the Bridge is asked what it can
        // run. Local (browser) storage cannot hold Bridge approvals.
        if (config) {
          const planned = await planPluginSites(
            parsed.sites,
            config.TvboxBridgeConfig,
            subscriptionId,
            request.signal,
          );
          plugins = planned.plugins;
          pluginSha256 = planned.pluginSha256;
          preview = {
            ...preview,
            sites: preview.sites.map((row) => {
              const bridge = planned.rows.get(row.id);
              return bridge ? { ...row, bridge } : row;
            }),
          };
        }
        if (
          previous?.lastValidCount &&
          parsed.sites.length < previous.lastValidCount / 2 &&
          !preview.issues.length
        )
          preview.issues.push({ code: 'unexpected-shrink' });
        if (preview.issues.length) {
          if (
            !parsed.sites.length ||
            preview.issues.some((issue) => !issue.recoverableChild)
          )
            return reply({ preview });
          if (previous && previous.url !== url) {
            preview.issues.push({ code: 'partial-url-change' });
            return reply({ preview });
          }
          preview = { ...preview, partial: true, removed: [] };
        }
      }
      if (request.signal.aborted)
        throw new TvboxRequestError('cancelled', 408, '请求已取消');
      preview = tvboxSnapshots.put({
        actor,
        revision,
        subscriptionRevision: previous?.revision || 0,
        localSignature,
        draft,
        preview,
        eligible,
        plugins,
        pluginSha256,
        bridgeVersion: config?.TvboxBridgeConfig?.updatedAt ?? '',
      });
      return reply({ preview });
    }

    const snapshot = tvboxSnapshots.get(body.previewId, actor);
    const previous = current(snapshot.draft.subscriptionId);
    const selected = ids(
      body.selectedIds,
      action === 'preview' ? CMS_VALIDATION_LIMIT : MAX_APPROVED,
    );
    if (
      action === 'commit' &&
      snapshot.preview.partial &&
      (body.acceptPartial !== true || !selected.length)
    )
      throw invalid('请明确确认仅导入本次读取成功的部分');
    const fingerprint = selectionFingerprint(selected);
    if (action === 'commit' && snapshot.committed) {
      if (snapshot.committed.fingerprint !== fingerprint) throw conflict();
      if (
        local &&
        !(
          (revision === snapshot.revision &&
            localSignature === snapshot.localSignature) ||
          (revision === snapshot.committed.local?.state.revision &&
            localSignature === snapshot.committed.local?.signature)
        )
      )
        throw conflict();
      return reply(snapshot.committed.result);
    }
    if (
      snapshot.revision !== revision ||
      snapshot.localSignature !== localSignature ||
      snapshot.subscriptionRevision !== (previous?.revision || 0)
    )
      throw conflict();
    if (selected.some((id) => !snapshot.eligible.has(id)))
      throw invalid('站点不属于此预览的原生候选');
    if (request.signal.aborted)
      throw new TvboxRequestError('cancelled', 408, '请求已取消');
    snapshot.busy = true;
    try {
      if (action === 'preview') {
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        if (!selected.length || !query || query.length > 80)
          throw invalid('请选择最多 8 条候选并填写验证关键词');
        const updates = await tvboxSnapshots.network(async () => {
          const timeout = AbortSignal.any([
            request.signal,
            AbortSignal.timeout(15000),
          ]);
          const result = new Map<
            string,
            Awaited<ReturnType<typeof verifyCms>>
          >();
          const rows = snapshot.preview.sites.filter(
            (site) =>
              selected.includes(site.id) && site.stage !== 'episodes-verified',
          );
          for (
            let index = 0;
            index < rows.length && !timeout.aborted;
            index += 2
          ) {
            await Promise.all(
              rows.slice(index, index + 2).map(async ({ id }) => {
                const site = snapshot.eligible.get(id);
                if (site)
                  result.set(id, await verifyCms(site.api, query, timeout));
              }),
            );
          }
          return result;
        });
        if (request.signal.aborted)
          throw new TvboxRequestError('cancelled', 408, '请求已取消');
        snapshot.preview = {
          ...snapshot.preview,
          sites: snapshot.preview.sites.map((site) => ({
            ...site,
            ...updates.get(site.id),
          })),
        };
        return reply({ preview: snapshot.preview });
      }
      const { draft, preview } = snapshot;
      const remove = draft.operation === 'delete';
      const listing = new Map(
        (previous?.lastListing ?? []).map((site) => [site.key, site]),
      );
      if (draft.operation === 'refresh') {
        if (
          selected.some(
            (id) =>
              !preview.sites.some(
                (site) => site.id === id && site.stage === 'episodes-verified',
              ),
          )
        )
          throw invalid('勾选项必须已通过 CMS 协议和集数验证');
        if (draft.removeMissing && !preview.partial)
          for (const key of listing.keys())
            if (!snapshot.eligible.has(key)) listing.delete(key);
        for (const id of selected) {
          const site = snapshot.eligible.get(id);
          if (site) listing.set(id, site);
        }
      }
      if (
        listing.size > MAX_APPROVED ||
        [...listing.values()].reduce((sum, item) => sum + item.api.length, 0) >
          48 * 1024
      )
        throw invalid('已批准条目超出单订阅容量');
      const now = Date.now();
      const next: SourcePoolSubscription = {
        ...previous,
        subscriptionId: draft.subscriptionId,
        format: 'tvbox',
        revision: (previous?.revision ?? 0) + 1,
        name: draft.name,
        url: draft.url,
        enabled: draft.enabled,
        lastListing: [...listing.values()],
        ...(draft.operation === 'refresh' &&
          preview.partial && {
            lastPartialAt: new Date(now).toISOString(),
            lastCompleteListing:
              previous?.lastCompleteListing ?? previous?.lastListing,
            lastAttemptAt: new Date(now).toISOString(),
          }),
        ...(draft.operation === 'refresh' &&
          !preview.partial && {
            lastPartialAt: undefined,
            lastCompleteListing: undefined,
            lastSuccessAt: new Date(now).toISOString(),
            lastAttemptAt: new Date(now).toISOString(),
            lastValidCount: preview.sites.length,
            contentDigest: preview.digest,
          }),
      };
      let envelope: LocalEnvelope | undefined;
      let result: object = { ok: true };
      if (local) {
        const state: LocalState = {
          revision: revision + 1,
          subscriptions: [
            ...subscriptions.filter(
              (sub) => sub.subscriptionId !== next.subscriptionId,
            ),
            ...(remove ? [] : [next]),
          ],
        };
        const encoded = JSON.stringify(state);
        if (Buffer.byteLength(encoded) > 700 * 1024)
          throw invalid('本地订阅配置超过容量');
        envelope = {
          state,
          signature: sign('tvbox-local-v1', encoded, password),
        };
        result = { ...result, local: envelope };
      } else if (config) {
        applyTvboxSubscription(config, next, remove, now);
        // Disabling or deleting the active plugin subscription stops its
        // Bridge sites at once; re-enabling needs a new confirmation.
        const bridge = config.TvboxBridgeConfig;
        let narrowed: TvboxBridgeConfig | undefined;
        if (
          bridge &&
          (bridge.pending?.subscriptionId === next.subscriptionId ||
            (bridge.managed?.subscriptionId === next.subscriptionId &&
              (remove || !next.enabled)))
        ) {
          const stopActive =
            bridge.managed?.subscriptionId === next.subscriptionId &&
            (remove || !next.enabled);
          const managedIds = new Set(
            stopActive
              ? bridge.managed?.sites.map((site) => site.sourceId)
              : [],
          );
          narrowed = {
            ...bridge,
            sources: bridge.sources.filter(
              (source) => !managedIds.has(source.id),
            ),
            managed:
              stopActive && bridge.managed
                ? { ...bridge.managed, sites: [] }
                : bridge.managed,
            pending:
              bridge.pending?.subscriptionId === next.subscriptionId
                ? undefined
                : bridge.pending,
            lastFailure: undefined,
            updatedAt: new Date(now).toISOString(),
          };
          config.TvboxBridgeConfig = narrowed;
        }
        await persistAdminConfigMutation(config).catch((error: unknown) => {
          if (error instanceof Error && error.message.includes('版本冲突'))
            throw conflict();
          throw error;
        });
        if (narrowed) bridgeApprovalChanged(narrowed);
      }
      snapshot.committed = { fingerprint, result, local: envelope };
      return reply(result);
    } finally {
      snapshot.busy = false;
    }
  } catch (error) {
    if (error instanceof TvboxRequestError)
      return outgoing({ code: error.code, error: error.message }, error.status);
    return outgoing(
      {
        code: 'internal',
        error: 'TVBox 操作失败，未收到保存确认，请刷新核对配置',
      },
      500,
    );
  }
}

/**
 * One confirmation for the plugin sites of a previewed subscription: the
 * selection is re-checked against the live Bridge, recorded as the managed
 * request and applied in the background. Approvals bind only after the
 * Bridge runs exactly this request (see bridge-managed.ts).
 */
export async function handleBridgeConnect(request: NextRequest) {
  try {
    const { auth } = authorizeTvboxOwner(request);
    if (auth.isLocalMode)
      throw new TvboxRequestError('bridge', 403, 'Bridge 需要数据库存储模式');
    const settings = bridgeSettings();
    if (!settings)
      throw new TvboxRequestError('bridge', 409, '服务端未部署 Bridge');
    const body = await readInput(request).catch((error) => {
      if (error instanceof TvboxRequestError) throw error;
      throw invalid('请求内容不是有效 JSON');
    });
    if (
      Object.keys(body).some(
        (key) =>
          !['previewId', 'selectedIds', 'adminVersion', 'replace'].includes(
            key,
          ),
      )
    )
      throw invalid('接入只接受预览标识和所选站点');
    const session = request.cookies.get(SESSION)?.value;
    if (!session || !/^[\da-f-]{36}$/.test(session))
      throw new TvboxRequestError(
        'expired',
        410,
        '预览无效或已过期，请重新预览',
      );
    const snapshot = tvboxSnapshots.get(
      body.previewId,
      actorOf(auth, request, session),
    );
    const selected = ids(body.selectedIds, MAX_PLUGIN_SITES);
    const plugins = snapshot.plugins;
    if (!selected.length || selected.some((id) => !plugins?.has(id)))
      throw invalid('所选站点不是本次预览中可接入的插件站点');
    const config = await getConfig();
    const saved = config.TvboxBridgeConfig;
    if (
      typeof body.adminVersion !== 'string' ||
      body.adminVersion !== (saved?.updatedAt ?? '')
    )
      throw conflict();
    const subscription = config.SourcePoolConfig?.subscriptions?.find(
      (sub) => sub.subscriptionId === snapshot.draft.subscriptionId,
    );
    if (
      subscription?.format !== 'tvbox' ||
      !subscription.enabled ||
      saved?.enabled === false ||
      (saved && saved.configId !== settings.configId) ||
      !snapshot.committed ||
      snapshot.connected ||
      !snapshot.draft.enabled ||
      snapshot.preview.partial ||
      snapshot.draft.operation !== 'refresh' ||
      snapshot.bridgeVersion !== body.adminVersion ||
      subscription.revision !== snapshot.subscriptionRevision + 1 ||
      subscription.contentDigest !== snapshot.preview.digest ||
      subscription.url !== snapshot.draft.url ||
      subscription.name !== snapshot.draft.name
    )
      throw new TvboxRequestError(
        'bridge',
        409,
        '请启用订阅和 Bridge，重新预览并保存完整订阅后接入',
      );
    if (
      saved?.managed &&
      saved.managed.subscriptionId !== subscription.subscriptionId &&
      body.replace !== true
    )
      throw new TvboxRequestError(
        'replace',
        409,
        `已有活动插件订阅「${saved.managed.subscriptionName}」，确认替换后才能接入`,
      );
    if (saved?.pending || managedApplyRunning())
      throw new TvboxRequestError('busy', 409, 'Bridge 正在应用配置，请稍后');
    const chosen = selected
      .map((id) => ({
        id,
        payload: plugins?.get(id) as Record<string, unknown>,
      }))
      .sort((a, b) =>
        JSON.stringify([a.payload.upstreamKey, a.id]) <
        JSON.stringify([b.payload.upstreamKey, b.id])
          ? -1
          : 1,
      );
    const payload = chosen.map((item) => item.payload);
    // Re-check now: the plugin or Bridge may have changed since the preview.
    const plan = await planBridgeConfig(
      payload,
      AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
    ).catch((error: unknown) => {
      if (request.signal.aborted) throw error;
      throw new TvboxRequestError('bridge', 502, 'Bridge 未连接，无法接入');
    });
    if (
      !plan.pluginSha256 ||
      plan.pluginSha256 !== snapshot.pluginSha256 ||
      !/^[a-f0-9]{64}$/.test(plan.pluginSha256) ||
      !Number.isSafeInteger(plan.revision) ||
      plan.sites.length !== payload.length ||
      plan.sites.some(
        (site, index) =>
          site.status !== 'ok' ||
          !site.sourceId ||
          payload[index].api !== `csp_${site.sourceId}` ||
          site.upstreamKey !== payload[index].upstreamKey,
      )
    )
      throw new TvboxRequestError(
        'bridge',
        409,
        'Bridge 或插件已在预览后变化，请重新预览',
      );
    const fingerprint = sha256(
      JSON.stringify([snapshot.preview.id, subscription.revision, payload]),
    );
    const now = new Date().toISOString();
    const sameSubscription =
      saved?.managed?.subscriptionId === subscription.subscriptionId;
    const next: TvboxBridgeConfig = {
      ...(saved ?? {
        autoRecovery: false,
        revision: 0,
        sources: [],
      }),
      configId: settings.configId,
      enabled: true,
      updatedAt: now,
      lastFailure: undefined,
      pending: {
        baseRevision: plan.revision,
        subscriptionRevision: subscription.revision,
        subscriptionId: subscription.subscriptionId || '',
        subscriptionName: subscription.name,
        pluginSha256: plan.pluginSha256,
        fingerprint,
        state: 'applying',
        requestedAt: now,
        sites: chosen.map((item, index) => ({
          siteId: item.id,
          upstreamHash: sha256(String(item.payload.upstreamKey)),
          sourceId: plan.sites[index].sourceId || '',
          name: String(item.payload.name || ''),
        })),
        revoked: (
          (sameSubscription
            ? saved?.managed?.revoked
            : saved?.revokedBySubscription?.[snapshot.draft.subscriptionId]) ??
          []
        ).filter((id) => !selected.includes(id)),
      },
    };
    config.TvboxBridgeConfig = next;
    await persistAdminConfigMutation(config).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes('版本冲突'))
        throw conflict();
      throw error;
    });
    bridgeApprovalChanged(next);
    snapshot.connected = true;
    startManagedApply({
      baseRevision: plan.revision,
      fingerprint,
      sites: payload,
    });
    return outgoing({ ok: true, saved: next, adminVersion: now }, 202);
  } catch (error) {
    if (error instanceof TvboxRequestError)
      return outgoing({ code: error.code, error: error.message }, error.status);
    return outgoing(
      { code: 'internal', error: '插件站点接入失败，请刷新后核对' },
      500,
    );
  }
}

function signOwner(username: string, password: string) {
  return createHmac('sha256', password).update(username).digest('hex');
}

function localInventory(
  subscriptions: SourcePoolSubscription[],
): ReturnType<typeof tvboxInventory> {
  return subscriptions.flatMap((sub) =>
    (sub.lastListing ?? []).map((site) => ({
      location: 'waiting' as const,
      source: {
        ...site,
        from: 'custom' as const,
        origin: sub.name,
        sources: [
          {
            subscriptionId: sub.subscriptionId || '',
            revision: sub.revision || 1,
            upstreamKey: site.key,
            name: site.name,
            api: site.api,
          },
        ],
      },
    })),
  );
}
