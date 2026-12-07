import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getAvailableApiSites, getCacheTime } from '@/lib/config';
import { getDetailFromApi } from '@/lib/downstream';
import { rewriteEpisodesForAdFilter } from '@/lib/episode-rewriter';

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
    const apiSites = await getAvailableApiSites(username);
    const apiSite = apiSites.find((site) => site.key === sourceCode);

    if (!apiSite) {
      return NextResponse.json(
        { error: '未找到对应的资源站配置' },
        { status: 400 },
      );
    }

    const result = await getDetailFromApi(apiSite, id);
    const cacheTime = await getCacheTime();

    const finalResult = await rewriteEpisodesForAdFilter(result, request);

    return NextResponse.json(finalResult, {
      headers: {
        'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
        'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Netlify-Vary': 'query',
      },
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: '读取详情失败',
        details: error instanceof Error ? error.message : 'unknown error',
      },
      { status: 500 },
    );
  }
}
