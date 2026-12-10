/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import { toSimplified } from '@/lib/chinese';
import {
  fetchDoubanJson,
  resolveServerDoubanProxyConfig,
} from '@/lib/douban-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_QUERY_LENGTH = 50;
const MAX_SUGGESTIONS = 8;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 300;

export interface SearchSuggestion {
  id: string;
  title: string;
  year: string;
  poster: string;
  episodes: number;
}

interface DoubanSuggestItem {
  id?: string;
  title?: string;
  year?: string;
  img?: string;
  episode?: string;
  type?: string;
}

const cache = new Map<
  string,
  { suggestions: SearchSuggestion[]; expiresAt: number }
>();

function readCache(key: string): SearchSuggestion[] | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.suggestions;
}

function writeCache(key: string, suggestions: SearchSuggestion[]) {
  // Map 按插入顺序迭代，超出上限时丢掉最早写入的
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { suggestions, expiresAt: Date.now() + CACHE_TTL_MS });
}

function toSuggestions(items: unknown): SearchSuggestion[] {
  if (!Array.isArray(items)) return [];
  return (items as DoubanSuggestItem[])
    .filter((item) => item?.type === 'movie' && item.id && item.title)
    .slice(0, MAX_SUGGESTIONS)
    .map((item) => ({
      id: String(item.id),
      title: String(item.title).trim(),
      year: /^\d{4}$/.test(item.year || '') ? String(item.year) : '',
      poster: item.img || '',
      episodes: Number.parseInt(item.episode || '', 10) || 0,
    }));
}

export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const raw = request.nextUrl.searchParams.get('q')?.trim() || '';
  if (!raw || raw.length > MAX_QUERY_LENGTH) {
    return NextResponse.json({ suggestions: [] });
  }

  let query = raw;
  try {
    query = await toSimplified(raw);
  } catch {
    // 转换失败时用原文查询
  }

  const cacheKey = query.toLowerCase();
  const cached = readCache(cacheKey);
  if (cached) {
    return NextResponse.json({ suggestions: cached });
  }

  try {
    const proxyConfig = await resolveServerDoubanProxyConfig(request);
    const { data } = await fetchDoubanJson<DoubanSuggestItem[]>(
      `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(query)}`,
      { ...proxyConfig, timeoutMs: 4000 },
    );
    const suggestions = toSuggestions(data);
    writeCache(cacheKey, suggestions);
    return NextResponse.json({ suggestions });
  } catch (error) {
    // 豆瓣不可用时不显示建议，也不缓存，下次输入再试
    console.warn('豆瓣搜索建议获取失败', error);
    return NextResponse.json({ suggestions: [] });
  }
}
