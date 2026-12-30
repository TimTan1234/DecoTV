/* eslint-disable @typescript-eslint/no-explicit-any,no-console */

import { NextRequest, NextResponse } from 'next/server';

import { resolveAdultFilter } from '@/lib/adult-filter';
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
import type { TvboxTarget } from '@/lib/tvbox/bridge-client';
import {
  cmsStandbys,
  searchBridgeGroups,
  searchPolicy,
} from '@/lib/tvbox/search-policy';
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

  if (!query) {
    return NextResponse.json(
      { results: [] },
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  }

  const config = await getConfig();
  const shouldFilterAdult = resolveAdultFilter(
    searchParams,
    config.SiteConfig.DisableYellowFilter,
  );
  const policy = searchPolicy(
    config,
    searchParams,
    username,
    shouldFilterAdult,
  );
  const { expand, bridgeActive } = policy;
  const eligibleSites = async () =>
    (await getAvailableApiSites(username)).filter(
      (site) => !shouldFilterAdult || !site.is_adult,
    );
  const firstRoundSites = policy.first
    ? []
    : selectTopQualitySources(await eligibleSites(), MAX_SEARCH_SOURCES);
  const expansionSites = policy.first
    ? []
    : await getExpansionSources(username, firstRoundSites);
  let cmsSites = expand ? expansionSites : firstRoundSites;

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
  const bridgeResults: any[][] = [];
  const overloadSources = new Set<'cms' | 'bridge'>();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20000)]);
  const searchSite = (
    site: (typeof cmsSites)[number],
    siteSignal: AbortSignal = signal,
  ) =>
    searchQueries.map((q) =>
      searchFromApi(site, q, {
        signal: siteSignal,
        onBridgeDetail:
          policy.first && site.bridgeSourceId
            ? (item) => {
                if (!siteSignal.aborted) bridgeResults.push([item]);
              }
            : undefined,
        onLocalOverload: () => {
          overloadSources.add(site.bridgeSourceId ? 'bridge' : 'cms');
        },
      }).catch((err) => {
        console.warn(`搜索失败 ${site.name} (query: ${q}):`, err.message);
        return []; // 返回空数组而不是抛出错误
      }),
    );
  // In TVBox-first mode this list is empty until the filtered Bridge results are known.
  const searchCms = () =>
    Promise.allSettled(cmsSites.flatMap((site) => searchSite(site)));
  const searchPromises = searchCms();
  // Bridge identity lookup, queuing, search and detail fan-out run in parallel
  // within one deadline. Fast CMS responses must not shorten that budget.
  const resolvedBridgeSites: typeof cmsSites = [];
  const bridgeController = new AbortController();
  let bridgeTimedOut = false;
  let bridgeDone = false;
  const visibleResults = (cms: Awaited<ReturnType<typeof searchCms>>) => {
    const apiSites = [...cmsSites, ...resolvedBridgeSites];
    const successResults = cms.flatMap((result) =>
      result.status === 'fulfilled' ? result.value : [],
    );
    let flattenedResults = [...successResults, ...bridgeResults.flat()].filter(
      (item) => item?.id,
    );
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
        const sourceKey = result.source_key || result.source;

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

    return flattenedResults;
  };
  const bridgeWork = bridgeActive
    ? (async () => {
        const startedAt = Date.now();
        const bridgeBudgetSignal = AbortSignal.timeout(BRIDGE_SEARCH_BUDGET_MS);
        const budget = AbortSignal.any([
          signal,
          bridgeController.signal,
          bridgeBudgetSignal,
        ]);
        const runGroup = async (
          target: TvboxTarget,
          bridgeSignal: AbortSignal,
        ) => {
          const sites = (
            await getBridgeSites(username, {
              playback: policy.playback,
              provider: policy.provider,
              target,
            })
          ).filter(
            (site) => !(shouldFilterAdult || policy.playback) || !site.is_adult,
          );
          resolvedBridgeSites.push(...sites);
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
                promise.then((items) => {
                  if (!perSiteSignal.aborted) bridgeResults.push(items);
                }),
              ),
          );
        };
        await searchBridgeGroups(
          policy,
          budget,
          runGroup,
          () =>
            !policy.shouldFallback(
              visibleResults([]).filter((item) => !item.bridge_supplement),
              normalizedQuery,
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
    const results = await searchPromises;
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
    let flattenedResults = visibleResults(results);
    if (
      !signal.aborted &&
      (policy.fallbackOnly ||
        policy.shouldFallback(flattenedResults, normalizedQuery))
    ) {
      cmsSites = await cmsStandbys(username, await eligibleSites());
      if (!signal.aborted) flattenedResults = visibleResults(await searchCms());
    }

    // 第一轮结果里没有片名包含关键词时，建议前端自动扩大搜索
    const expansion = expand
      ? undefined
      : policy.first
        ? policy.manualExpansion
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
