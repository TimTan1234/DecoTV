import type { PoolCandidate } from './admin.types';
import { toSimplifiedSync } from './chinese';
import {
  type ApiSite,
  getAvailableApiSites,
  getConfig,
  getUserEnabledApiKeys,
  toApiSite,
} from './config';
import { dedupeSearchSites } from './player/playback-session';
import {
  normalizeSourcePoolConfig,
  rankSourcesByQuality,
} from './source-heartbeat';
import {
  collidesWithSources,
  isAdultSite,
  isUsableCandidate,
} from './source-pool';
import { sourceEnabled } from './source-pool-model';
import { getBridgeSites } from './tvbox/source-adapters';

/** 正式源 + 候选源，搜索时最多用到的源数。 */
export const MAX_EXPANDED_SEARCH_SOURCES = Math.max(
  1,
  Number(process.env.MAX_EXPANDED_SEARCH_SOURCES) || 20,
);

/** 转简体、小写，去掉空白、标点和符号，用于片名与关键词的包含比较。 */
export function normalizeTitleForMatch(text: string): string {
  return toSimplifiedSync(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/** 结果里是否有片名包含关键词（比较前都做简体、去空白标点）。关键词归一后为空视为已命中。 */
export function hasTitleMatch(
  results: { title?: string }[],
  query: string,
): boolean {
  const needle = normalizeTitleForMatch(query);
  if (!needle) return true;
  return results.some((r) =>
    normalizeTitleForMatch(r.title || '').includes(needle),
  );
}

/** 可用于扩大搜索 / 播放的候选：可用（最近有效、连续有效、公网地址）且不是成人源。 */
export function isExpansionCandidate(candidate: PoolCandidate): boolean {
  return isUsableCandidate(candidate) && !isAdultSite(candidate);
}

/**
 * 从候选池挑扩大搜索的源（纯函数）：可用、非成人，按质量排序，
 * 与第一轮的源按 key / 规范化 api 去重，最多 limit - 第一轮源数 个。
 */
export function selectExpansionSources(
  pool: PoolCandidate[],
  firstRound: Pick<ApiSite, 'key' | 'api'>[],
  limit = MAX_EXPANDED_SEARCH_SOURCES,
): ApiSite[] {
  const room = limit - firstRound.length;
  if (room <= 0) return [];
  return rankSourcesByQuality(
    pool.filter(
      (c) => isExpansionCandidate(c) && !collidesWithSources(c, firstRound),
    ),
  )
    .slice(0, room)
    .map(toApiSite);
}

/**
 * 当前用户可用的候选池。正式源受用户 / 用户组 enabledApis 限制的用户不能用候选源，
 * 只有能访问全部源的用户可以。
 */
async function getUserPool(username?: string): Promise<PoolCandidate[]> {
  const config = await getConfig();
  if (getUserEnabledApiKeys(config, username)) return [];
  const policy = normalizeSourcePoolConfig(config.SourcePoolConfig);
  return (config.SourcePool || []).filter(
    (source) =>
      !(source.tvboxBinding || source.tvboxManaged) ||
      sourceEnabled(source, policy),
  );
}

export async function getExpansionSources(
  username: string | undefined,
  firstRound: ApiSite[],
): Promise<ApiSite[]> {
  return selectExpansionSources(await getUserPool(username), firstRound);
}

/** Playback-only bounded continuation. Existing search expansion keeps its API. */
export async function getPlaybackExpansionSources(
  username: string | undefined,
  eligibleFormal: ApiSite[],
  firstRound: ApiSite[],
): Promise<ApiSite[]> {
  const selected: ApiSite[] = [...firstRound];
  const continuation: ApiSite[] = [];
  const add = (site: ApiSite) => {
    if (collidesWithSources(site, selected)) return;
    selected.push(site);
    continuation.push(site);
  };
  rankSourcesByQuality(eligibleFormal).forEach(add);
  rankSourcesByQuality(
    (await getUserPool(username)).filter(isExpansionCandidate),
  )
    .map(toApiSite)
    .forEach(add);
  // Bridge sources come last and only when the owner allowed them in recovery,
  // so their latency never displaces CMS candidates inside the 18 s budget.
  return [
    ...dedupeSearchSites(continuation),
    ...(await getBridgeSites(username, { playback: true })).filter(
      (site) => !site.is_adult,
    ),
  ];
}

/** 按 key 找源：先找用户可用的正式源，找不到再找可用候选源。候选源不会因此转为正式源。 */
export async function findApiSite(
  key: string,
  username?: string,
): Promise<ApiSite | undefined> {
  const formal = (await getAvailableApiSites(username)).find(
    (s) => s.key === key,
  );
  if (formal) return formal;
  const candidate = (await getUserPool(username)).find(
    (c) => c.key === key && isExpansionCandidate(c),
  );
  if (candidate) return toApiSite(candidate);
  return (await getBridgeSites(username, { key })).find(
    (site) => site.key === key,
  );
}
