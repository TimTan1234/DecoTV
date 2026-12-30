/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getAvailableApiSites, getConfig } from '@/lib/config';
import { getFallbackCover } from '@/lib/cover-fallback';
import {
  fetchDoubanJson,
  resolveServerDoubanProxyConfig,
} from '@/lib/douban-proxy';
import { searchFromApi } from '@/lib/downstream';
import { tvboxFirstEnabled } from '@/lib/tvbox/search-mode';
import { yellowWords } from '@/lib/yellow';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_TITLE_LENGTH = 100;
const MAX_SOURCES = 3;

interface DoubanSuggestItem {
  title?: string;
  year?: string;
  img?: string;
}

export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const title = searchParams.get('title')?.trim() ?? '';
  const rawYear = searchParams.get('year')?.trim() ?? '';
  const year = /^\d{4}$/.test(rawYear) ? rawYear : undefined;
  if (!title || title.length > MAX_TITLE_LENGTH) {
    return NextResponse.json({ error: '缺少或无效的 title' }, { status: 400 });
  }

  const username =
    getAuthInfoFromCookie(request)?.username ||
    (authResult.isLocalMode ? '__local__' : '');

  try {
    const cover = await getFallbackCover(title, year, {
      searchDouban: async (query) => {
        const proxyConfig = await resolveServerDoubanProxyConfig(request);
        const { data } = await fetchDoubanJson<DoubanSuggestItem[]>(
          `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(query)}`,
          { ...proxyConfig, timeoutMs: 6000 },
        );
        return (Array.isArray(data) ? data : []).map((item) => ({
          title: item.title,
          year: item.year,
          poster: item.img,
        }));
      },
      searchSources: async (query) => {
        // A missing poster is not a video miss. Never trigger speculative CMS searches.
        if (tvboxFirstEnabled()) return [];
        const config = await getConfig();
        const sites = (await getAvailableApiSites(username))
          .filter((site) => !site.is_adult)
          .slice(0, MAX_SOURCES);
        const lists = await Promise.all(
          sites.map((site) => searchFromApi(site, query)),
        );
        return lists
          .flat()
          .filter(
            (item) =>
              config.SiteConfig.DisableYellowFilter ||
              !yellowWords.some((word: string) =>
                (item.type_name || '').includes(word),
              ),
          );
      },
    });
    return NextResponse.json(
      { cover },
      { headers: { 'Cache-Control': 'private, max-age=3600' } },
    );
  } catch (error) {
    console.error('查找替代封面失败', error);
    return NextResponse.json({ error: '查找替代封面失败' }, { status: 500 });
  }
}
