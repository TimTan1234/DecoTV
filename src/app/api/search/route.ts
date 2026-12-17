/* eslint-disable @typescript-eslint/no-explicit-any,no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { toSimplified } from '@/lib/chinese';
import { getAvailableApiSites, getConfig } from '@/lib/config';
import { searchFromApi } from '@/lib/downstream';
import { rewriteEpisodesForAdFilterMany } from '@/lib/episode-rewriter';
import { getExpansionSources, hasTitleMatch } from '@/lib/search-expansion';
import { rankSearchResults } from '@/lib/search-ranking';
import {
  MAX_SEARCH_SOURCES,
  selectTopQualitySources,
} from '@/lib/source-heartbeat';
import { bridgeSettings, legadoSettings } from '@/lib/tvbox/bridge-client';
import {
  BRIDGE_SEARCH_BUDGET_MS,
  getBridgeSites,
} from '@/lib/tvbox/source-adapters';
import {
  buildResolutionFilterFromSearchParams,
  filterSearchResultsByResolution,
  formatResolutionLabel,
} from '@/lib/video-quality';
import { yellowWords } from '@/lib/yellow';

/** Margin reserved for response assembly so Bridge wait never overshoots its budget. */
const BRIDGE_RESPONSE_MARGIN_MS = 250;

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const requestStartedAt = Date.now();
  // 使用统一的认证函数，支持本地模式和数据库模式
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // 获取用户名（本地模式可能没有 username）
  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authInfo?.username || (authResult.isLocalMode ? '__local__' : '');

  const { searchParams } = new URL(request.url);
  const query = searchParams.get('q');
  const resolutionFilter = buildResolutionFilterFromSearchParams(searchParams);
  // expand=1：只搜候选源（第一轮之外的补充搜索）
  const expand = searchParams.get('expand') === '1';

  if (!query) {
    return NextResponse.json(
      { results: [] },
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  }

  const config = await getConfig();
  const allAvailableSites = await getAvailableApiSites(username);

  // 🔒 成人内容过滤逻辑
  // URL 参数优先级: ?adult=1 (显示成人) > ?filter=off (显示成人) > 全局配置
  const adultParam = searchParams.get('adult'); // OrionTV 风格参数
  const filterParam = searchParams.get('filter'); // TVBox 风格参数

  let shouldFilterAdult = !config.SiteConfig.DisableYellowFilter; // 默认使用全局配置

  // URL 参数覆盖全局配置
  if (adultParam === '1' || adultParam === 'true') {
    shouldFilterAdult = false; // 显式启用成人内容
  } else if (adultParam === '0' || adultParam === 'false') {
    shouldFilterAdult = true; // 显式禁用成人内容
  } else if (filterParam === 'off' || filterParam === 'disable') {
    shouldFilterAdult = false; // 禁用过滤 = 显示成人内容
  } else if (filterParam === 'on' || filterParam === 'enable') {
    shouldFilterAdult = true; // 启用过滤 = 隐藏成人内容
  }

  const eligibleSites = shouldFilterAdult
    ? allAvailableSites.filter((site) => !site.is_adult)
    : allAvailableSites;
  const firstRoundSites = selectTopQualitySources(
    eligibleSites,
    MAX_SEARCH_SOURCES,
  );
  const expansionSites = await getExpansionSources(username, firstRoundSites);
  const cmsSites = expand ? expansionSites : firstRoundSites;
  const bridgeActive =
    !expand &&
    (Boolean(config.TvboxBridgeConfig?.enabled && bridgeSettings()) ||
      Boolean(config.LegadoSources?.length && legadoSettings()));

  // 将搜索关键词规范化为简体中文，提升繁体用户搜索体验
  let normalizedQuery = query;
  try {
    if (query) {
      normalizedQuery = await toSimplified(query);
    }
  } catch (e) {
    console.warn('繁体转简体失败，使用原始关键词', (e as any)?.message || e);
    normalizedQuery = query;
  }

  // 准备搜索关键词列表：如果转换后的关键词与原词不同，则同时搜索两者
  const searchQueries = [normalizedQuery];
  if (query && normalizedQuery !== query) {
    searchQueries.push(query);
  }

  // 添加超时控制和错误处理，避免慢接口拖累整体响应
  // 对每个站点，尝试搜索所有关键词
  const overloadSources = new Set<'cms' | 'bridge'>();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20000)]);
  const searchSite = (
    site: (typeof cmsSites)[number],
    siteSignal: AbortSignal = signal,
  ) =>
    searchQueries.map((q) =>
      searchFromApi(site, q, {
        signal: siteSignal,
        onLocalOverload: () => {
          overloadSources.add(site.bridgeSourceId ? 'bridge' : 'cms');
        },
      }).catch((err) => {
        console.warn(`搜索失败 ${site.name} (query: ${q}):`, err.message);
        return []; // 返回空数组而不是抛出错误
      }),
    );
  // Start CMS searches immediately; never block them on Bridge identity cold start.
  const searchPromises = cmsSites.flatMap((site) => searchSite(site));
  // Bridge identity lookup, queuing, search and detail fan-out run in parallel
  // within one deadline. Fast CMS responses must not shorten that budget.
  const bridgeResults: any[][] = [];
  let resolvedBridgeSites: typeof cmsSites = [];
  const bridgeController = new AbortController();
  let bridgeTimedOut = false;
  let bridgeDone = false;
  const bridgeWork = bridgeActive
    ? (async () => {
        const startedAt = Date.now();
        const bridgeBudgetSignal = AbortSignal.timeout(BRIDGE_SEARCH_BUDGET_MS);
        const bridgeSignal = AbortSignal.any([
          signal,
          bridgeController.signal,
          bridgeBudgetSignal,
        ]);
        const sites = (await getBridgeSites(username)).filter(
          (site) => !shouldFilterAdult || !site.is_adult,
        );
        resolvedBridgeSites = sites;
        if (!sites.length || bridgeSignal.aborted) {
          if (bridgeBudgetSignal.aborted && !signal.aborted) {
            bridgeTimedOut = true;
          }
          return;
        }
        const remainingBudget =
          BRIDGE_SEARCH_BUDGET_MS - (Date.now() - startedAt);
        if (remainingBudget <= 0) {
          bridgeTimedOut = true;
          return;
        }
        const perSiteSignal = AbortSignal.any([
          bridgeSignal,
          AbortSignal.timeout(remainingBudget),
        ]);
        await Promise.allSettled(
          sites
            .flatMap((site) => searchSite(site, perSiteSignal))
            .map((promise) =>
              promise.then((items) => bridgeResults.push(items)),
            ),
        );
        if (bridgeBudgetSignal.aborted && !signal.aborted) {
          bridgeTimedOut = true;
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          bridgeDone = true;
        })
    : null;
  let bridgeLate = false;

  try {
    const results = await Promise.allSettled(searchPromises);
    if (bridgeWork) {
      if (bridgeDone) {
        bridgeLate = bridgeTimedOut;
      } else {
        const elapsed = Date.now() - requestStartedAt;
        const graceMs = Math.max(
          0,
          BRIDGE_SEARCH_BUDGET_MS - BRIDGE_RESPONSE_MARGIN_MS - elapsed,
        );
        if (graceMs <= 0) {
          bridgeLate = true;
          bridgeController.abort();
        } else {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timedOutInGrace = await Promise.race([
            bridgeWork.then(() => false),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(true), graceMs);
            }),
          ]);
          clearTimeout(timer);
          bridgeLate = timedOutInGrace || bridgeTimedOut;
          if (timedOutInGrace) bridgeController.abort();
        }
      }
    }
    const apiSites = [...cmsSites, ...resolvedBridgeSites];
    const successResults = results
      .filter((result) => result.status === 'fulfilled')
      .map((result) => (result as PromiseFulfilledResult<any>).value);
    let flattenedResults = [...successResults, ...bridgeResults].flat();

    // 去重：根据 source 和 id 去重
    const uniqueResultsMap = new Map<string, any>();
    flattenedResults.forEach((item) => {
      const key = `${item.source}|${item.id}`;
      if (!uniqueResultsMap.has(key)) {
        uniqueResultsMap.set(key, item);
      }
    });
    flattenedResults = Array.from(uniqueResultsMap.values());

    // 🔒 成人内容过滤逻辑
    // shouldFilterAdult=true 表示启用过滤(过滤成人内容)
    // shouldFilterAdult=false 表示禁用过滤(显示所有内容)
    if (shouldFilterAdult) {
      flattenedResults = flattenedResults.filter((result) => {
        const typeName = result.type_name || '';
        const sourceKey = result.source_key || '';

        // 检查视频源是否标记为成人资源
        const source = apiSites.find((s) => s.key === sourceKey);
        if (source && source.is_adult) {
          return false; // 过滤掉标记为成人资源的源
        }

        // 检查分类名称是否包含敏感关键词
        return !yellowWords.some((word: string) => typeName.includes(word));
      });
    }

    // 🎯 智能排序：按相关性对搜索结果排序（使用规范化关键词）
    flattenedResults = rankSearchResults(
      flattenedResults,
      normalizedQuery || query,
    );

    flattenedResults = filterSearchResultsByResolution(
      flattenedResults,
      resolutionFilter,
    );

    // 第一轮结果里没有片名包含关键词时，建议前端自动扩大搜索
    const expansion = expand
      ? undefined
      : {
          sources: expansionSites.length,
          suggested:
            expansionSites.length > 0 &&
            !hasTitleMatch(flattenedResults, normalizedQuery || query),
        };

    const partial = overloadSources.size
      ? {
          partialReason: 'local-overload',
          overloadSources: [...overloadSources].sort(),
          ...(bridgeLate && { bridgeTimedOut: true }),
        }
      : bridgeLate
        ? { partialReason: 'bridge-timeout' }
        : {};
    if (flattenedResults.length === 0) {
      // no cache if empty
      return NextResponse.json(
        { results: [], normalizedQuery, expansion, ...partial },
        { status: 200, headers: { 'Cache-Control': 'private, no-store' } },
      );
    }

    const rewrittenResults = await rewriteEpisodesForAdFilterMany(
      flattenedResults,
      request,
    );

    return NextResponse.json(
      { results: rewrittenResults, normalizedQuery, expansion, ...partial },
      {
        headers: {
          'Cache-Control': 'private, no-store',
          'X-Adult-Filter': shouldFilterAdult ? 'enabled' : 'disabled', // 调试信息
          'X-Min-Resolution': resolutionFilter.minLevel
            ? formatResolutionLabel(resolutionFilter.minLevel)
            : 'off',
          'X-Resolution-Strict': resolutionFilter.strict ? 'true' : 'false',
        },
      },
    );
  } catch {
    return NextResponse.json({ error: '搜索失败' }, { status: 500 });
  }
}
