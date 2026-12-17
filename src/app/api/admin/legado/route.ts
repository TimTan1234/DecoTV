import { type NextRequest, NextResponse } from 'next/server';

import { persistAdminConfigMutation } from '@/lib/admin-config-mutation';
import { getConfig } from '@/lib/config';
import { isAdultSite } from '@/lib/source-pool';
import { authorizeTvboxOwner, readInput } from '@/lib/tvbox/admin';
import {
  BridgeError,
  callLegado,
  legadoSettings,
} from '@/lib/tvbox/bridge-client';
import { TvboxRequestError } from '@/lib/tvbox/snapshots';

export const runtime = 'nodejs';
const json = (data: object, status = 200) =>
  NextResponse.json(data, {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  });

function failure(error: unknown) {
  if (error instanceof TvboxRequestError)
    return json(
      {
        error: error.status === 403 ? '请以站长身份从本站操作' : error.message,
      },
      error.status,
    );
  if (error instanceof BridgeError) {
    if (error.code === 'unreviewed')
      return json({ error: '此链接尚未列入服务端审核清单' }, 400);
    if (error.code === 'digest-mismatch')
      return json({ error: '书源内容已变更，请重新审核规则' }, 409);
    return json({ error: '书源导入失败，请检查服务连接、令牌和上游站点' }, 502);
  }
  return json({ error: '保存失败，请刷新后重试' }, 500);
}

export async function GET(request: NextRequest) {
  try {
    const { auth } = authorizeTvboxOwner(request);
    return json({ configured: Boolean(legadoSettings()) && !auth.isLocalMode });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const { auth } = authorizeTvboxOwner(request);
    if (auth.isLocalMode) return json({ error: '影视书源需要数据库模式' }, 403);
    const body = await readInput(request);
    const before = (await getConfig()).LegadoSources ?? [];
    let next;
    if (body.action === 'remove' && typeof body.id === 'string') {
      next = before.filter((s) => s.id !== body.id);
    } else if (
      body.action === 'import' &&
      typeof body.url === 'string' &&
      /^https:\/\/shuyuan-api\.yiove\.com\/import\/book-source\/[a-f0-9-]{36}$/.test(
        body.url,
      )
    ) {
      const result = (await callLegado(
        'config',
        { url: body.url },
        { timeoutMs: 10000, signal: request.signal },
      )) as Record<string, unknown> | null;
      if (
        !result ||
        typeof result.id !== 'string' ||
        result.id !== body.url.split('/').pop() ||
        typeof result.identity !== 'string' ||
        !/^[a-f0-9]{64}$/.test(result.identity) ||
        typeof result.name !== 'string' ||
        !result.name.trim() ||
        result.name.length > 120
      )
        return json({ error: '书源返回信息无效' }, 502);
      const { id, name, identity } = result;
      next = [
        ...before.filter((s) => s.id !== id),
        {
          id,
          name,
          identity,
          is_adult: isAdultSite({ key: id, name, api: '' }),
        },
      ];
    } else return json({ error: '请填写 Yiove 单条书源导入链接' }, 400);
    request.signal.throwIfAborted();
    const config = await getConfig();
    if (JSON.stringify(before) !== JSON.stringify(config.LegadoSources ?? []))
      return json({ error: '书源已变更，请刷新后重试' }, 409);
    await persistAdminConfigMutation({ ...config, LegadoSources: next });
    return json({ ok: true });
  } catch (error) {
    return failure(error);
  }
}
