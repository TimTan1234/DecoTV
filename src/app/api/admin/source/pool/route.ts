/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import type { AdminConfig, SourcePoolConfig } from '@/lib/admin.types';
import { persistAdminConfigMutation } from '@/lib/admin-config-mutation';
import { getAuthSecret, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { normalizeSourcePoolConfig } from '@/lib/source-heartbeat';
import {
  promoteCandidate,
  removeCandidate,
  runSourcePool,
  setSourcePinned,
} from '@/lib/source-pool';

export const runtime = 'nodejs';

type PoolAction =
  | 'run'
  | 'sync'
  | 'update_config'
  | 'promote'
  | 'remove_candidate'
  | 'pin';

interface PoolRequestBody {
  action?: PoolAction;
  config?: Partial<SourcePoolConfig>;
  key?: string;
  pinned?: boolean;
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

    if (action === 'run' || action === 'sync') {
      const result = await runSourcePool(adminConfig, {
        getLatestConfig: getConfig,
        forceSync: true,
        syncOnly: action === 'sync',
      });
      await persistAdminConfigMutation(result.config);
      return NextResponse.json(
        { ok: true, summary: result.summary },
        { headers: NO_STORE },
      );
    }

    if (action === 'update_config') {
      const { enabled, subscriptions, targetActive, syncIntervalHours } =
        body.config || {};
      adminConfig.SourcePoolConfig = normalizeSourcePoolConfig({
        ...normalizeSourcePoolConfig(adminConfig.SourcePoolConfig),
        ...(enabled !== undefined && { enabled }),
        ...(subscriptions !== undefined && { subscriptions }),
        ...(targetActive !== undefined && { targetActive }),
        ...(syncIntervalHours !== undefined && { syncIntervalHours }),
      });
      await persistAdminConfigMutation(adminConfig);
      return NextResponse.json(
        { ok: true, poolConfig: adminConfig.SourcePoolConfig },
        { headers: NO_STORE },
      );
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
