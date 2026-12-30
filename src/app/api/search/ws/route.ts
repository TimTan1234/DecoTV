/* eslint-disable @typescript-eslint/no-explicit-any,no-console */

import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';

import { resolveAdultFilter } from '@/lib/adult-filter';
import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { toSimplified } from '@/lib/chinese';
import { getAvailableApiSites, getConfig } from '@/lib/config';
import { searchFromApi } from '@/lib/downstream';
import { rewriteEpisodesForAdFilterMany } from '@/lib/episode-rewriter';
import {
  dedupeSearchSites,
  PLAYBACK_SEARCH_DEFAULTS,
  untilAborted,
} from '@/lib/player/playback-session';
import {
  getExpansionSources,
  getPlaybackExpansionSources,
} from '@/lib/search-expansion';
import { rankSearchResults } from '@/lib/search-ranking';
import {
  MAX_SEARCH_SOURCES,
  selectTopQualitySources,
} from '@/lib/source-heartbeat';
import type { TvboxTarget } from '@/lib/tvbox/bridge-client';
import {
  BridgeSearchStats,
  createFirstDetailGate,
  PLAYBACK_BRIDGE_BUDGET_MS,
} from '@/lib/tvbox/playback-search';
import { CMS_STANDBY_LIMIT } from '@/lib/tvbox/search-mode';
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

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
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
    return new Response(JSON.stringify({ error: '搜索关键词不能为空' }), {
      status: 400,
      headers: {
        'Content-Type': 'application/json',
      },
    });
  }

  const config = await getConfig();
  // 与 /api/search 一致：先按 adult / filter 参数和全局配置决定是否过滤成人源，再取前 N 个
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
  const {
    expand,
    playback: playbackRequest,
    bridgeActive: firstRoundBridge,
  } = policy;
  const eligible = async () =>
    (await getAvailableApiSites(username)).filter(
      (site) => !shouldFilterAdult || !site.is_adult,
    );
  const eligibleSites = policy.first ? [] : await eligible();
  const firstRoundSites = selectTopQualitySources(
    playbackRequest ? dedupeSearchSites(eligibleSites) : eligibleSites,
    MAX_SEARCH_SOURCES,
  );
  const playback = expand && playbackRequest;
  const { maxSites, batchSites } = PLAYBACK_SEARCH_DEFAULTS;
  const offset = Math.min(
    maxSites,
    Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0),
  );
  const remaining = Math.max(
    0,
    Math.min(
      maxSites - firstRoundSites.length - offset,
      parseInt(searchParams.get('remaining') || String(maxSites), 10) || 0,
    ),
  );
  const seenSites = new Set(searchParams.getAll('seenSite').slice(0, maxSites));
  const seenApis = new Set(searchParams.getAll('seenApi').slice(0, maxSites));
  const apiKey = (api: string) =>
    createHash('sha256')
      .update(api.trim().replace(/\/$/, '').toLowerCase())
      .digest('hex')
      .slice(0, 24);
  const siteIdentity = (site: { key: string; api: string }) => ({
    key: site.key,
    apiKey: apiKey(site.api),
  });
  const canFilterSeen = seenSites.size > 0 || seenApis.size > 0;
  // A fallback is one bounded batch. Apply "seen" after the cap so a
  // continuation cannot promote a sixth source, even as quality scores change.
  const continuation = !playback
    ? []
    : policy.first
      ? policy.fallbackOnly && offset === 0 && !request.signal.aborted
        ? await cmsStandbys(username, await eligible())
        : []
      : await getPlaybackExpansionSources(
          username,
          eligibleSites,
          firstRoundSites,
        );
  const apiSites = playback
    ? canFilterSeen
      ? continuation
          .filter(
            (site) =>
              !seenSites.has(site.key) && !seenApis.has(apiKey(site.api)),
          )
          .slice(0, Math.min(batchSites, remaining))
      : continuation.slice(offset, offset + Math.min(batchSites, remaining))
    : expand && !policy.first
      ? await getExpansionSources(username, firstRoundSites)
      : firstRoundSites;

  // 将搜索关键词规范化为简体中文
  let normalizedQuery = query;
  try {
    if (query) {
      normalizedQuery = await toSimplified(query);
    }
  } catch (e) {
    console.warn('繁体转简体失败', e);
  }

  // 准备搜索关键词列表
  const searchQueries = [normalizedQuery];
  if (query && normalizedQuery !== query) {
    searchQueries.push(query);
  }

  // 共享状态
  let streamClosed = false;

  // 创建可读流
  const streamLifetime = new AbortController();
  const searchSignal = AbortSignal.any([request.signal, streamLifetime.signal]);
  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();

      // 辅助函数：安全地向控制器写入数据
      const safeEnqueue = (data: Uint8Array) => {
        try {
          if (
            streamClosed ||
            (!controller.desiredSize && controller.desiredSize !== 0)
          ) {
            // 流已标记为关闭或控制器已关闭
            return false;
          }
          controller.enqueue(data);
          return true;
        } catch (error) {
          // 控制器已关闭或出现其他错误
          console.warn('Failed to enqueue data:', error);
          streamClosed = true;
          return false;
        }
      };

      // 发送开始事件
      const startEvent = `data: ${JSON.stringify({
        type: 'start',
        query,
        normalizedQuery,
        totalSources: apiSites.length,
        ...(playbackRequest
          ? {
              sites: apiSites.map(siteIdentity),
            }
          : {}),
        resolutionFilter: resolutionFilter.minLevel
          ? {
              minResolution: formatResolutionLabel(resolutionFilter.minLevel),
              strict: resolutionFilter.strict,
            }
          : null,
        timestamp: Date.now(),
      })}\n\n`;

      if (!safeEnqueue(encoder.encode(startEvent))) {
        return; // 连接已关闭，提前退出
      }

      // 记录已完成的源数量
      let completedSources = 0;
      const allResults: any[] = [];

      // 没有可搜的源（例如 expand=1 但候选池为空）：直接完成，否则流永远不会关闭
      if (!policy.first && apiSites.length === 0 && !firstRoundBridge) {
        const completeEvent = `data: ${JSON.stringify({
          type: 'complete',
          totalResults: 0,
          completedSources: 0,
          timestamp: Date.now(),
        })}\n\n`;
        if (safeEnqueue(encoder.encode(completeEvent))) {
          try {
            controller.close();
          } catch (error) {
            console.warn('Failed to close controller:', error);
          }
        }
        return;
      }

      const bridgeDiagnostics = {
        identityMs: 0,
        timedOut: false,
        sites: [] as { source: string; stats: BridgeSearchStats }[],
      };
      const yearParam = searchParams.get('year') || '';
      const year = /^\d{4}$/.test(yearParam) ? yearParam : '';
      const runSiteSearch = async (
        site: (typeof apiSites)[number],
        siteSignal = AbortSignal.any([
          searchSignal,
          AbortSignal.timeout(20000),
        ]),
        gate?: () => Promise<void>,
      ) => {
        let overloaded = false;
        const sent = new Set<string>();
        const publish = async (resultsArrays: any[][]) => {
          if (siteSignal.aborted || streamClosed) return;
          // NOTE: 展平并去重 —— 强制过滤 null/undefined，防止上游返回非标准结构
          let results = resultsArrays
            .flat()
            .filter(
              (r: any) => r != null && typeof r === 'object' && r.id,
            ) as any[];
          const uniqueMap = new Map();
          results.forEach((r) => uniqueMap.set(r.id, r));
          results = Array.from(uniqueMap.values()).filter(
            (item) => !sent.has(item.id),
          );
          if (!results.length && sent.size) return;
          for (const item of results) sent.add(item.id);

          // 成人内容过滤
          let filteredResults: any[] = results;
          if (shouldFilterAdult) {
            filteredResults = (results ?? []).filter((result: any) => {
              if (!result) return false;
              const typeName = result.type_name || '';
              // 检查源是否标记为成人资源
              if (site.is_adult) {
                return false;
              }
              // 检查分类名称关键词
              return !yellowWords.some((word: string) =>
                typeName.includes(word),
              );
            });
          }

          // NOTE: 无论过滤结果如何，确保 filteredResults 始终为有效数组
          filteredResults = Array.isArray(filteredResults)
            ? filteredResults
            : [];

          // 🎯 智能排序：按相关性对该源的结果排序
          try {
            filteredResults = rankSearchResults(
              filteredResults,
              normalizedQuery,
            );
          } catch (rankError) {
            console.warn(`排序失败 ${site.name}:`, rankError);
            // 排序失败时保持过滤后的原始顺序
          }

          filteredResults = filterSearchResultsByResolution(
            filteredResults,
            resolutionFilter,
          );

          // 发送该源的搜索结果
          if (!streamClosed) {
            const rewrittenResults = await rewriteEpisodesForAdFilterMany(
              filteredResults,
              request,
            );
            if (siteSignal.aborted || streamClosed) return;
            const sourceEvent = `data: ${JSON.stringify({
              type: 'source_result',
              source: site.key,
              sourceName: site.name,
              results: rewrittenResults,
              ...(overloaded ? { partialReason: 'local-overload' } : {}),
              timestamp: Date.now(),
            })}\n\n`;

            if (!safeEnqueue(encoder.encode(sourceEvent))) {
              streamClosed = true;
              return; // 连接已关闭，停止处理
            }
          }

          if (filteredResults.length > 0) {
            allResults.push(...filteredResults);
          }
        };
        try {
          const common = {
            signal: siteSignal,
            lane: playbackRequest
              ? ('recovery' as const)
              : ('interactive' as const),
            onLocalOverload: () => {
              overloaded = true;
            },
          };
          if (!gate) {
            await publish(
              await Promise.all(
                searchQueries.map((q) =>
                  searchFromApi(site, q, {
                    ...common,
                    onBridgeDetail:
                      policy.first && site.bridgeSourceId
                        ? (item) => publish([[item]])
                        : undefined,
                  }),
                ),
              ),
            );
            return;
          }
          const stats = new BridgeSearchStats();
          bridgeDiagnostics.sites.push({ source: site.key, stats });
          let ready: Promise<void> | undefined;
          const firstDetailDone = () => (ready ??= gate());
          try {
            // Try the original spelling only on a clean miss. This keeps
            // both spellings within one three-detail allowance per site.
            for (const q of searchQueries) {
              const results = await searchFromApi(site, q, {
                ...common,
                playbackBridge: {
                  stats,
                  year,
                  firstDetailDone,
                  emit: (result) => publish([[result]]),
                },
              });
              if (siteSignal.aborted || streamClosed) return;
              if (results.length || stats.searchHits || stats.partialReason) {
                if (!sent.size) await publish([results]);
                return;
              }
            }
            await publish([]);
          } finally {
            void firstDetailDone();
          }
        } catch (error) {
          if (siteSignal.aborted || streamClosed) return;
          console.warn(`搜索失败 ${site.name}:`, error);

          // 发送源错误事件
          if (!streamClosed) {
            const errorEvent = `data: ${JSON.stringify({
              type: 'source_error',
              source: site.key,
              sourceName: site.name,
              error: error instanceof Error ? error.message : '搜索失败',
              timestamp: Date.now(),
            })}\n\n`;

            if (!safeEnqueue(encoder.encode(errorEvent))) {
              streamClosed = true;
              return; // 连接已关闭，停止处理
            }
          }
        } finally {
          // In TVBox-first mode count the whole group when its deadline
          // expires, including a late site that ignores cancellation.
          if (!policy.first || !site.bridgeSourceId) completedSources += 1;
        }
      };

      // Bridge identity, queueing and detail requests
      // share one deadline, including when the shared identity lookup stalls.
      const searchPromises = apiSites.map((site) => runSiteSearch(site));
      const searchBridgeSites = async () => {
        const started = Date.now();
        const deadline = AbortSignal.timeout(
          playbackRequest && !policy.first
            ? PLAYBACK_BRIDGE_BUDGET_MS
            : BRIDGE_SEARCH_BUDGET_MS,
        );
        const budget = AbortSignal.any([searchSignal, deadline]);
        let announced = 0;
        const runGroup = async (target: TvboxTarget, signal: AbortSignal) => {
          const available = await untilAborted(
            getBridgeSites(username, {
              playback: playbackRequest,
              provider: policy.provider,
              target,
            }),
            signal,
          );
          if (target === 'primary')
            bridgeDiagnostics.identityMs = Date.now() - started;
          bridgeDiagnostics.timedOut = deadline.aborted;
          if (!available || signal.aborted || streamClosed) return;
          const eligible = available.filter(
            (site) => !(playbackRequest || shouldFilterAdult) || !site.is_adult,
          );
          const sites = playbackRequest
            ? eligible.slice(
                0,
                Math.max(
                  0,
                  maxSites -
                    announced -
                    (policy.first ? CMS_STANDBY_LIMIT : apiSites.length),
                ),
              )
            : eligible;
          if (!sites.length) return;
          if (playbackRequest || policy.first) {
            // Announce late-discovered sites before searching so expansion skips
            // them even while their first-round requests are still in flight.
            announced += sites.length;
            const event = {
              type: 'bridge_sites',
              totalSources: apiSites.length + announced,
              ...(playbackRequest && { sites: sites.map(siteIdentity) }),
            };
            if (
              !safeEnqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
            )
              return;
          }
          const gate = playbackRequest
            ? createFirstDetailGate(sites.length)
            : undefined;
          await untilAborted(
            Promise.allSettled(
              sites.map((site) => runSiteSearch(site, signal, gate)),
            ),
            signal,
          );
        };
        await searchBridgeGroups(
          policy,
          budget,
          runGroup,
          () =>
            !policy.shouldFallback(
              allResults.filter((item) => !item.bridge_supplement),
              normalizedQuery,
            ),
        );
        if (policy.first) completedSources += announced;
        bridgeDiagnostics.timedOut = deadline.aborted;
      };
      if (firstRoundBridge) searchPromises.push(searchBridgeSites());

      // 等待所有搜索完成后再发送 complete 事件并关闭流
      await Promise.allSettled(searchPromises);
      if (
        !streamClosed &&
        !searchSignal.aborted &&
        policy.shouldFallback(allResults, normalizedQuery)
      ) {
        const standbys = await cmsStandbys(username, await eligible());
        const event = {
          type: 'fallback_sites',
          totalSources: completedSources + standbys.length,
          ...(playbackRequest && { sites: standbys.map(siteIdentity) }),
        };
        if (
          !searchSignal.aborted &&
          standbys.length &&
          safeEnqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'))
        ) {
          await Promise.allSettled(standbys.map((site) => runSiteSearch(site)));
        }
      }
      if (!streamClosed) {
        const completeEvent = `data: ${JSON.stringify({
          type: 'complete',
          totalResults: allResults.length,
          ...(policy.first &&
            !expand && { expansion: policy.manualExpansion, normalizedQuery }),
          ...(firstRoundBridge && playbackRequest && { bridgeDiagnostics }),
          completedSources,
          timestamp: Date.now(),
        })}\n\n`;

        if (safeEnqueue(encoder.encode(completeEvent))) {
          try {
            controller.close();
          } catch (error) {
            console.warn('Failed to close controller:', error);
          }
        }
      }
    },

    cancel() {
      // 客户端断开连接时，标记流已关闭
      streamClosed = true;
      streamLifetime.abort();
    },
  });

  // 返回流式响应
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-store',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
