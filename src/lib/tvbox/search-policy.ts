import { bridgeSettings } from './bridge-client';
import { CMS_STANDBY_LIMIT, tvboxFirstEnabled } from './search-mode';
import { legadoApiSites } from './source-adapters';
import type { AdminConfig } from '../admin.types';
import type { ApiSite } from '../config';
import { matchesPlayTarget } from '../player/match-target';
import { getExpansionSources, hasTitleMatch } from '../search-expansion';
import { rankSourcesByQuality } from '../source-heartbeat';
import { collidesWithSources } from '../source-pool';
import type { SearchResult } from '../types';

/** Take the cap AFTER user permissions, content filters, ranking and deduplication.
 * Fill vacancies only from the same approved expansion pool as ordinary search. */
export async function cmsStandbys(
  username: string | undefined,
  eligible: ApiSite[],
) {
  const selected: ApiSite[] = [];
  const add = (sites: ApiSite[]) => {
    for (const site of sites) {
      if (selected.length >= CMS_STANDBY_LIMIT) break;
      if (
        !site.key ||
        !site.api ||
        site.bridgeSourceId ||
        collidesWithSources(site, selected)
      )
        continue;
      selected.push(site);
    }
  };
  // The player may temporarily cool down a line or observe a lower resolution.
  // Neither should rotate other viewers' standby lists mid-session. Use saved
  // heartbeat/peak quality with a deterministic tie-break for membership.
  const stable = eligible
    .map((site) => ({ ...site, cooling: false, observedHeight: 0 }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const ranked = rankSourcesByQuality(stable);
  add(ranked.filter((site) => site.lastHeartbeatStatus !== 'invalid'));
  if (selected.length < CMS_STANDBY_LIMIT) {
    add(await getExpansionSources(username, selected));
    // A failed heartbeat is weaker evidence than a validated pool candidate,
    // but the source may still work when no better standby is available.
    add(ranked.filter((site) => site.lastHeartbeatStatus === 'invalid'));
  }
  return selected;
}

/**
 * The player owns exact episode matching and can reuse explicit Bridge details.
 * Only it splits a lookup into two requests. Other clients get the complete
 * decision from this request. Ordinary "expand" remains manual (Legado only).
 */
export function searchPolicy(
  config: AdminConfig,
  params: URLSearchParams,
  username: string,
  filterAdult: boolean,
) {
  const first = tvboxFirstEnabled();
  const expand = params.get('expand') === '1';
  const playback = params.get('playback') === '1';
  const primaryOnly =
    first && playback && !expand && params.get('phase') === 'primary';
  const fallbackOnly =
    first && playback && expand && params.get('phase') === 'fallback';
  const tvbox = Boolean(
    config.TvboxBridgeConfig?.enabled &&
    bridgeSettings() &&
    (!playback || config.TvboxBridgeConfig.autoRecovery),
  );
  const manualCount = legadoApiSites(config, username).filter(
    (site) => !filterAdult || !site.is_adult,
  ).length;
  const manual = manualCount > 0;
  const provider = !first
    ? undefined
    : expand
      ? ('legado' as const)
      : ('tvbox' as const);
  const bridgeActive = first
    ? expand
      ? !playback && manual
      : tvbox
    : !expand && (tvbox || manual);

  return {
    first,
    expand,
    playback,
    fallbackOnly,
    provider,
    bridgeActive,
    manualExpansion: {
      sources: manualCount,
      suggested: false,
    },
    shouldFallback(results: SearchResult[], query: string) {
      if (!first || expand || primaryOnly) return false;
      const usable = results.filter((item) =>
        item.episodes?.some((url) => url?.trim()),
      );
      const year = params.get('year') || '';
      const type = params.get('stype');
      const searchType = type === 'tv' || type === 'movie' ? type : undefined;
      if (playback || searchType || year || params.get('exact') === '1') {
        return !usable.some((item) =>
          matchesPlayTarget(item, { title: query, year, searchType }),
        );
      }
      return !usable.length || !hasTitleMatch(usable, query);
    },
  };
}
