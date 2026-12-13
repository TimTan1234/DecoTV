/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import type { AdminConfig, SourceHeartbeatConfig } from '@/lib/admin.types';
import { persistAdminConfigMutation } from '@/lib/admin-config-mutation';
import { getAuthSecret, verifyApiAuth } from '@/lib/auth';
import { getConfig, getLocalModeConfig } from '@/lib/config';
import {
  normalizeSourceHeartbeatConfig,
  runSourceHeartbeat,
  type VideoSourceEntry,
} from '@/lib/source-heartbeat';
import { createServerSourceProbe } from '@/lib/source-heartbeat-server';

export const runtime = 'nodejs';

interface HeartbeatRequestBody {
  action?: 'run' | 'update_config';
  config?: Partial<SourceHeartbeatConfig>;
  sources?: VideoSourceEntry[];
  heartbeatConfig?: Partial<SourceHeartbeatConfig>;
}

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

  try {
    const body = (await request
      .json()
      .catch(() => ({}))) as HeartbeatRequestBody;
    const action = body.action || 'run';

    if (authResult.isLocalMode) {
      if (action === 'update_config') {
        const normalized = normalizeSourceHeartbeatConfig(body.config);
        return NextResponse.json(
          {
            ok: true,
            storageMode: 'local',
            heartbeatConfig: normalized,
          },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      }

      const tempConfig = getLocalModeConfig();
      if (Array.isArray(body.sources)) {
        tempConfig.SourceConfig = body.sources.map((s) => ({ ...s }));
      }
      if (body.heartbeatConfig) {
        tempConfig.SourceHeartbeatConfig = normalizeSourceHeartbeatConfig(
          body.heartbeatConfig,
        );
      }

      const result = await runSourceHeartbeat(tempConfig, {
        probeFn: createServerSourceProbe(false),
      });
      return NextResponse.json(
        {
          ok: true,
          storageMode: 'local',
          summary: result.summary,
          results: result.results,
          activeValidCount: result.activeValidCount,
          lowSourceWarning: result.lowSourceWarning,
          sources: result.config.SourceConfig,
          heartbeatConfig: result.config.SourceHeartbeatConfig,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const adminConfig = await getConfig();
    if (!isAdminUser(authResult.username, adminConfig)) {
      return NextResponse.json({ error: '权限不足' }, { status: 401 });
    }

    if (action === 'update_config') {
      const current = normalizeSourceHeartbeatConfig(
        adminConfig.SourceHeartbeatConfig,
      );
      adminConfig.SourceHeartbeatConfig = normalizeSourceHeartbeatConfig({
        ...current,
        ...body.config,
      });
      await persistAdminConfigMutation(adminConfig);
      return NextResponse.json(
        {
          ok: true,
          heartbeatConfig: adminConfig.SourceHeartbeatConfig,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    if (action === 'run') {
      const result = await runSourceHeartbeat(adminConfig, {
        probeFn: createServerSourceProbe(true),
        getLatestConfig: getConfig,
        persistConfig: persistAdminConfigMutation,
      });
      return NextResponse.json(
        {
          ok: true,
          summary: result.summary,
          results: result.results,
          activeValidCount: result.activeValidCount,
          lowSourceWarning: result.lowSourceWarning,
          sources: result.config.SourceConfig,
          heartbeatConfig: result.config.SourceHeartbeatConfig,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    return NextResponse.json({ error: '未知操作' }, { status: 400 });
  } catch (error) {
    console.error('视频源心跳检测失败:', error);
    return NextResponse.json(
      {
        error: '视频源心跳检测失败',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
