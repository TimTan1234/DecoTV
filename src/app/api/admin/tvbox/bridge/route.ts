import { type NextRequest, NextResponse } from 'next/server';

import type { TvboxBridgeConfig } from '@/lib/admin.types';
import { persistAdminConfigMutation } from '@/lib/admin-config-mutation';
import { getConfig } from '@/lib/config';
import { isAdultSite } from '@/lib/source-pool';
import { authorizeTvboxOwner, readInput } from '@/lib/tvbox/admin';
import {
  BridgeError,
  bridgeHealth,
  bridgeSettings,
  currentBridgeIdentity,
  fetchBridgeRegistry,
  supplementSettings,
} from '@/lib/tvbox/bridge-client';
import {
  bridgeApprovalChanged,
  managedApplyRunning,
  managedErrorText,
  revokeManaged,
  startManagedApply,
} from '@/lib/tvbox/bridge-managed';
import { TvboxRequestError } from '@/lib/tvbox/snapshots';
import {
  bridgeSiteKey,
  bridgeStageSnapshot,
  supplementApiSite,
} from '@/lib/tvbox/source-adapters';

export const runtime = 'nodejs';

const noStore = { 'Cache-Control': 'private, no-store' };
const json = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: noStore });

/** Sites the Bridge has registered for the deployer-pinned config. */
async function remoteSources(signal: AbortSignal) {
  const registry = await fetchBridgeRegistry(signal);
  return {
    configId: registry.configId,
    revision: registry.revision,
    identity: registry.identity,
    plugin: registry.plugin,
    managed: registry.managed,
    sources: registry.sources.map(({ adult, ...source }) => ({
      ...source,
      upstreamKey: undefined,
      is_adult: isAdultSite({
        key: source.id,
        name: source.name,
        api: '',
        is_adult: adult === true,
      }),
    })),
  };
}

/** Approval state for the admin UI; an approval that no longer matches is never used. */
function approvalState(
  saved: TvboxBridgeConfig | null | undefined,
  remote?: { configId: string; revision: number; identity: string },
) {
  if (!saved) return 'none';
  if (!saved.identity) return saved.managed ? 'pending' : 'legacy';
  if (!remote) return 'unverified';
  return saved.configId === remote.configId &&
    saved.revision === remote.revision &&
    saved.identity === remote.identity
    ? 'current'
    : 'stale';
}

function failure(error: unknown) {
  if (error instanceof TvboxRequestError)
    return json({ error: error.message }, error.status);
  if (error instanceof BridgeError)
    return json({ error: `Bridge 请求失败（${error.code}）` }, 502);
  if (error instanceof Error && error.message.includes('版本冲突'))
    return json({ error: '配置已经变更，请刷新后重试' }, 409);
  return json({ error: 'Bridge 管理请求失败' }, 500);
}

const conflict = (message: string) =>
  new TvboxRequestError('bridge', 409, message);

export async function GET(request: NextRequest) {
  try {
    const { auth } = authorizeTvboxOwner(request);
    const settings = bridgeSettings();
    const config = await getConfig();
    const saved = config.TvboxBridgeConfig ?? null;
    const base = {
      configured: Boolean(settings),
      configId: settings?.configId,
      localMode: auth.isLocalMode,
      saved,
      // Optimistic concurrency token for the stored approval block.
      adminVersion: saved?.updatedAt ?? '',
    };
    if (!settings) return json({ ...base, approval: approvalState(saved) });
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(10000),
    ]);
    const pinned = supplementSettings();
    const [health, extra] = await Promise.all([
      bridgeHealth(signal),
      pinned ? currentBridgeIdentity('supplement') : null,
    ]);
    const series = supplementApiSite(config, extra);
    let remote;
    let remoteError;
    try {
      remote = await remoteSources(signal);
    } catch (error) {
      if (request.signal.aborted) throw error;
      remoteError = error instanceof BridgeError ? error.code : 'invalid';
    }
    const current = saved;
    if (saved?.pending && !auth.isLocalMode) startManagedApply();
    return json({
      ...base,
      saved: current,
      adminVersion: current?.updatedAt ?? '',
      approval: approvalState(current, remote),
      health,
      ...(pinned && {
        supplement: {
          name: series?.name || '剧集补充源',
          key: series?.key,
          status: !saved?.enabled
            ? 'disabled'
            : series
              ? 'ready'
              : 'unavailable',
        },
      }),
      remote,
      remoteError,
      applying: managedApplyRunning() || remoteError === 'applying',
      managedError: managedErrorText(
        current,
        health.ready ? remote : undefined,
      ),
      pluginChanged: Boolean(
        current?.managed &&
        remote?.plugin &&
        remote.plugin.sha256 !== current.managed.pluginSha256,
      ),
      stages: bridgeStageSnapshot(),
    });
  } catch (error) {
    return failure(error);
  }
}

/**
 * Two kinds of change:
 *
 * - `restrict` only ever narrows the stored approval (disable the Bridge,
 *   disable automatic recovery, revoke sites or clear all). It needs neither
 *   the Bridge nor TVBOX_BRIDGE_URL, so an owner can shut a broken or removed
 *   Bridge off. Fields that would widen access are ignored by construction.
 * - `approve` (default) binds a reviewed registry: configId, revision and
 *   identity must equal what the owner saw, and every selected site must be
 *   eligible in the registry re-read now. Any difference is a 409.
 *
 * Both require the stored block to be unchanged since the owner loaded it.
 */
export async function POST(request: NextRequest) {
  try {
    const { auth } = authorizeTvboxOwner(request);
    if (auth.isLocalMode)
      throw new TvboxRequestError('bridge', 403, 'Bridge 需要数据库存储模式');
    const body = await readInput(request);
    const config = await getConfig();
    const saved = config.TvboxBridgeConfig;
    if (
      typeof body.adminVersion !== 'string' ||
      body.adminVersion !== (saved?.updatedAt ?? '')
    )
      throw conflict('Bridge 批准已被其他管理员修改，请刷新后重试');

    let next: TvboxBridgeConfig;
    if (body.action === 'restrict') {
      if (!saved) return json({ ok: true, saved: null });
      const revoke = new Set(
        (Array.isArray(body.revoke) ? body.revoke : []).filter(
          (id): id is string => typeof id === 'string',
        ),
      );
      next = {
        ...saved,
        pending:
          body.enabled === false || body.clear === true || revoke.size
            ? undefined
            : saved.pending,
        lastFailure: undefined,
        enabled: saved.enabled && body.enabled !== false,
        autoRecovery:
          saved.autoRecovery === true && body.autoRecovery !== false,
        sources:
          body.clear === true
            ? []
            : saved.sources.filter((source) => !revoke.has(source.id)),
        managed: revokeManaged(saved, revoke, body.clear === true),
        updatedAt: new Date().toISOString(),
      };
    } else {
      const settings = bridgeSettings();
      if (!settings)
        throw new TvboxRequestError(
          'bridge',
          409,
          '服务端未配置 TVBOX_BRIDGE_URL',
        );
      if (
        body.configId !== settings.configId ||
        typeof body.expectedRevision !== 'number' ||
        typeof body.expectedIdentity !== 'string'
      )
        throw conflict('批准必须基于当前审阅的 Bridge 配置');
      const approved = new Set(
        (Array.isArray(body.approved) ? body.approved : [])
          .filter((id): id is string => typeof id === 'string')
          .slice(0, 500),
      );
      // Re-read the registry; approvals bind to what the owner reviewed.
      const remote = await remoteSources(
        AbortSignal.any([request.signal, AbortSignal.timeout(10000)]),
      );
      if (
        remote.configId !== body.configId ||
        remote.revision !== body.expectedRevision ||
        remote.identity !== body.expectedIdentity
      )
        throw conflict('Bridge 插件或配置已在审阅后变更，请刷新并重新审阅');
      if (saved?.pending) throw conflict('请等待接入结果，或先停用 Bridge');
      if (remote.managed?.active && approved.size) {
        if (
          !saved?.managed ||
          saved.managed.fingerprint !== remote.managed.fingerprint ||
          !config.SourcePoolConfig?.subscriptions?.some(
            (s) =>
              s.subscriptionId === saved.managed?.subscriptionId && s.enabled,
          ) ||
          [...approved].some(
            (id) => !saved.managed?.sites.some((site) => site.sourceId === id),
          )
        )
          throw conflict('请从已启用的订阅重新预览并确认插件站点');
      }
      const eligible = new Map(
        remote.sources
          .filter((source) => !source.reason)
          .map((source) => [source.id, source]),
      );
      const refused = [...approved].filter((id) => !eligible.has(id));
      if (refused.length)
        throw conflict(
          `以下站点当前不可批准：${refused.slice(0, 5).join('、')}`,
        );
      next = {
        // Manual approval of the registry under review; a managed list that
        // produced this registry stays attached so later binds keep working.
        ...(saved?.revokedBySubscription && {
          revokedBySubscription: saved.revokedBySubscription,
        }),
        ...(saved?.managed &&
          remote.managed?.fingerprint === saved.managed.fingerprint && {
            managed: revokeManaged(
              saved,
              new Set(
                saved.managed.sites
                  .filter((site) => !approved.has(site.sourceId))
                  .map((site) => site.sourceId),
              ),
              false,
            ),
          }),
        enabled: body.enabled === true,
        autoRecovery: body.autoRecovery === true,
        configId: settings.configId,
        revision: remote.revision,
        identity: remote.identity,
        updatedAt: new Date().toISOString(),
        sources: remote.sources
          .filter((source) => approved.has(source.id))
          .map((source) => ({
            id: source.id,
            key: bridgeSiteKey(settings.configId, source.id),
            name: source.name,
            is_adult: source.is_adult,
          })),
      };
    }
    request.signal.throwIfAborted();
    config.TvboxBridgeConfig = next;
    await persistAdminConfigMutation(config);
    // Old candidates, media addresses and stage records stop with the approval.
    bridgeApprovalChanged(next);
    return json({ ok: true, saved: next, adminVersion: next.updatedAt });
  } catch (error) {
    return failure(error);
  }
}
