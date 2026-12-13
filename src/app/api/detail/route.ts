import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getDetailFromApi } from '@/lib/downstream';
import { rewriteEpisodesForAdFilter } from '@/lib/episode-rewriter';
import { findApiSite } from '@/lib/search-expansion';
import { BridgeError } from '@/lib/tvbox/bridge-client';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authInfo?.username || (authResult.isLocalMode ? '__local__' : '');

  const { searchParams } = new URL(request.url);
  const id = (searchParams.get('id') || '').trim();
  const sourceCode = (searchParams.get('source') || '').trim();

  if (!id || !sourceCode) {
    return NextResponse.json(
      { error: 'id 和 source 不能为空' },
      { status: 400 },
    );
  }

  if (!/^[\w-]+$/.test(id)) {
    return NextResponse.json(
      { error: '资源站详情 id 格式无效' },
      { status: 400 },
    );
  }

  try {
    const apiSite = await findApiSite(sourceCode, username);

    if (!apiSite) {
      return NextResponse.json(
        { error: '未找到对应的资源站配置' },
        { status: 400 },
      );
    }

    const result = await getDetailFromApi(apiSite, id, {
      username,
      signal: request.signal,
    });

    const finalResult = await rewriteEpisodesForAdFilter(result, request);

    return NextResponse.json(finalResult, {
      headers: {
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    if (
      error instanceof BridgeError &&
      (error.code === 'metadata-unavailable' ||
        error.code === 'metadata-mismatch')
    ) {
      return NextResponse.json(
        {
          error:
            error.code === 'metadata-mismatch'
              ? '无法确认影片身份（插件元数据与记录不匹配）'
              : '插件详情缺少影片标题且无法可靠恢复元数据',
          code: error.code,
        },
        { status: 422, headers: { 'Cache-Control': 'private, no-store' } },
      );
    }
    return NextResponse.json(
      {
        error: '读取详情失败',
        details: error instanceof Error ? error.message : 'unknown error',
      },
      { status: 500 },
    );
  }
}
