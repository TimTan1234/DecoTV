/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import type { AdminConfig, SourcePoolConfig } from '@/lib/admin.types';
import { persistAdminConfigMutation } from '@/lib/admin-config-mutation';
import { getAuthSecret, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { normalizeSourcePoolConfig } from '@/lib/source-heartbeat';
import {
  confirmSubscriptionSnapshot,
  managePoolRecord,
  promoteCandidate,
  removeCandidate,
  resolveLegacyCandidate,
  runSourcePool,
  setSourcePinned,
} from '@/lib/source-pool';
import {
  allocateCandidates,
  reconcileSources,
  sourcesFor,
} from '@/lib/source-pool-model';

export const runtime = 'nodejs';

type PoolAction =
  | 'resolve_legacy'
  | 'run'
  | 'sync'
  | 'update_config'
  | 'promote'
  | 'remove_candidate'
  | 'pin'
  | 'retry_subscription'
  | 'confirm_snapshot'
  | 'ignore'
  | 'restore'
  | 'unignore'
  | 'split_conflict'
  | 'merge_conflict';

interface PoolRequestBody {
  action?: PoolAction;
  config?: Partial<SourcePoolConfig>;
  key?: string;
  pinned?: boolean;
  subscriptionId?: string;
  snapshotId?: string;
  conflictGroup?: string;
}

const NO_STORE = { 'Cache-Control': 'no-store' };

function isAdminUser(
  username: string | undefined,
  adminConfig: AdminConfig,
): boolean {
  if (!username) return false;
  if (username === process.env.USERNAME) return true;
  const userEntry = adminConfig.UserConfig.Users.find(
    (u) => u.username === username,
  );
  return Boolean(userEntry && userEntry.role === 'admin' && !userEntry.banned);
}

export async function POST(request: NextRequest) {
  getAuthSecret();
  const authResult = verifyApiAuth(request);

  if (!authResult.isLocalMode && !authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // 候选源池靠服务端定时任务和存储运行，本地存储模式暂不支持
  if (authResult.isLocalMode) {
    return NextResponse.json(
      { ok: false, storageMode: 'local', error: '候选源池需要服务端存储' },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const body = (await request.json().catch(() => ({}))) as PoolRequestBody;
    const action = body.action || 'run';

    const adminConfig = await getConfig();
    if (!isAdminUser(authResult.username, adminConfig)) {
      return NextResponse.json({ error: '权限不足' }, { status: 401 });
    }

    if (action === 'retry_subscription' && !body.subscriptionId)
      return NextResponse.json({ error: '缺少订阅ID' }, { status: 400 });
    if (
      action === 'run' ||
      action === 'sync' ||
      action === 'retry_subscription'
    ) {
      const result = await runSourcePool(adminConfig, {
        getLatestConfig: getConfig,
        forceSync: true,
        persistConfig: persistAdminConfigMutation,
        syncOnly: action !== 'run',
        subscriptionId: body.subscriptionId,
      });
      return NextResponse.json(
        { ok: true, summary: result.summary },
        { headers: NO_STORE },
      );
    }

    if (action === 'update_config') {
      const {
        enabled,
        subscriptions,
        targetActive,
        syncIntervalHours,
        observationOnly,
      } = body.config || {};
      const previous = normalizeSourcePoolConfig(adminConfig.SourcePoolConfig);
      adminConfig.SourcePool = (adminConfig.SourcePool || []).map((c) => ({
        ...c,
        sources: sourcesFor(c, previous.subscriptions),
        legacyUnresolved:
          c.legacyUnresolved ??
          (!c.sources?.length && !sourcesFor(c, previous.subscriptions).length),
      }));
      adminConfig.SourceConfig = adminConfig.SourceConfig.map((c) => ({
        ...c,
        sources: sourcesFor(c, previous.subscriptions),
        legacyUnresolved:
          c.legacyUnresolved ??
          (!c.sources?.length && !sourcesFor(c, previous.subscriptions).length),
      }));
      adminConfig.SourcePoolConfig = normalizeSourcePoolConfig({
        ...previous,
        ...(enabled !== undefined && { enabled }),
        ...(observationOnly !== undefined && { observationOnly }),
        ...(subscriptions !== undefined && {
          subscriptions: [
            ...previous.subscriptions.filter((sub) => sub.format === 'tvbox'),
            ...subscriptions
              .filter(
                (sub) =>
                  sub.format !== 'tvbox' &&
                  !previous.subscriptions.some(
                    (item) =>
                      item.format === 'tvbox' &&
                      item.subscriptionId === sub.subscriptionId,
                  ),
              )
              .map((sub) => {
                const existing = previous.subscriptions.find(
                  (item) =>
                    item.format !== 'tvbox' &&
                    (sub.subscriptionId
                      ? item.subscriptionId === sub.subscriptionId
                      : item.url === sub.url),
                );
                return existing
                  ? {
                      ...existing,
                      name: sub.name,
                      url: sub.url,
                      enabled: sub.enabled,
                      priority: sub.priority,
                      ...(existing.url !== sub.url && {
                        lastListing: undefined,
                        pendingSnapshot: undefined,
                        lastAttemptAt: undefined,
                        nextRetryAt: undefined,
                        lastValidCount: undefined,
                        lastSuccessAt: undefined,
                      }),
                      revision:
                        (existing.revision || 1) +
                        (existing.url !== sub.url ? 1 : 0),
                    }
                  : {
                      name: sub.name,
                      url: sub.url,
                      enabled: sub.enabled,
                      priority: sub.priority,
                    };
              }),
          ],
        }),
        ...(targetActive !== undefined && { targetActive }),
        ...(syncIntervalHours !== undefined && { syncIntervalHours }),
      });
      const updatedPool = adminConfig.SourcePoolConfig;
      const migrated = reconcileSources(
        [...(adminConfig.SourcePool || []), ...(updatedPool.waiting || [])],
        adminConfig.SourceConfig,
        updatedPool,
        [],
        Date.now(),
      );
      const allocation = allocateCandidates(
        migrated.pool,
        updatedPool,
        Date.now(),
      );
      adminConfig.SourceConfig = migrated.formal;
      adminConfig.SourcePool = allocation.pool;
      updatedPool.waiting = allocation.waiting;
      await persistAdminConfigMutation(adminConfig);
      return NextResponse.json(
        { ok: true, poolConfig: adminConfig.SourcePoolConfig },
        { headers: NO_STORE },
      );
    }

    if (
      action === 'resolve_legacy' ||
      action === 'confirm_snapshot' ||
      action === 'ignore' ||
      action === 'restore' ||
      action === 'unignore' ||
      action === 'split_conflict' ||
      action === 'merge_conflict'
    ) {
      const result =
        action === 'resolve_legacy'
          ? resolveLegacyCandidate(
              adminConfig,
              body.key || '',
              body.subscriptionId || '',
            )
          : action === 'confirm_snapshot'
            ? confirmSubscriptionSnapshot(
                adminConfig,
                body.subscriptionId || '',
                body.snapshotId || '',
              )
            : managePoolRecord(
                adminConfig,
                body.key || '',
                action,
                Date.now(),
                body.conflictGroup,
              );
      if (!result.ok)
        return NextResponse.json({ error: result.error }, { status: 409 });
      await persistAdminConfigMutation(adminConfig);
      return NextResponse.json({ ok: true }, { headers: NO_STORE });
    }

    if (
      action === 'promote' ||
      action === 'remove_candidate' ||
      action === 'pin'
    ) {
      if (!body.key) {
        return NextResponse.json({ error: '缺少 key 参数' }, { status: 400 });
      }
      const result =
        action === 'promote'
          ? promoteCandidate(adminConfig, body.key)
          : action === 'remove_candidate'
            ? removeCandidate(adminConfig, body.key)
            : setSourcePinned(adminConfig, body.key, Boolean(body.pinned));
      if (!result.ok) {
        return NextResponse.json({ error: result.error }, { status: 400 });
      }
      await persistAdminConfigMutation(adminConfig);
      return NextResponse.json({ ok: true }, { headers: NO_STORE });
    }

    return NextResponse.json({ error: '未知操作' }, { status: 400 });
  } catch (error) {
    console.error('候选源池操作失败:', error);
    return NextResponse.json(
      {
        error: '候选源池操作失败',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
