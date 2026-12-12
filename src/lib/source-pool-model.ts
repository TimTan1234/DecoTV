import SHA256 from 'crypto-js/sha256';

import type {
  PoolCandidate,
  SourceConfigEntry,
  SourcePoolConfig,
  SourcePoolSubscription,
} from './admin.types';
import { SOURCE_POOL_POLICY } from './source-pool-policy';

/** Stable, browser-safe identity; full canonical address remains the equality check. */
export function stableId(value: string): string {
  return SHA256(value).toString();
}

export function endpointId(api: string): string {
  let u: URL;
  try {
    u = new URL(api);
  } catch {
    return `invalid_${stableId(api)}`;
  }
  return `ep_${stableId(`${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`)}`;
}
function resetRequest(source: SourceConfigEntry, api: string): void {
  Object.assign(source, {
    api,
    endpointRevision: (source.endpointRevision || 1) + 1,
    playbackStatus: 'unverified',
    lastPlaybackAt: undefined,
    playbackHistory: [],
    lastHeartbeatAt: undefined,
    lastHeartbeatStatus: undefined,
    lastHeartbeatSpeedMbps: undefined,
    lastHeartbeatHeight: undefined,
    lastPeakAt: undefined,
    lastPeakSpeedMbps: undefined,
    qualitySamples: [],
    verificationStartedAt: undefined,
    consecutiveValid: 0,
    heartbeatFailCount: 0,
    lastProbeAttemptAt: undefined,
    nextProbeAt: undefined,
  });
}
export function subscriptionIdentity(
  sub: SourcePoolSubscription,
  index: number,
): SourcePoolSubscription {
  return {
    ...sub,
    subscriptionId: sub.subscriptionId || `sub_${stableId(sub.url)}_${index}`,
    revision: sub.revision || 1,
    priority: sub.priority ?? index,
  };
}
export function sourcesFor(
  c: SourceConfigEntry & { origin?: string },
  subs: SourcePoolSubscription[],
) {
  if (c.sources?.length) return c.sources;
  if (c.legacyUnresolved !== undefined) return [];
  const matches = subs.filter((s) => s.name === c.origin);
  return matches.length === 1
    ? [
        {
          subscriptionId: matches[0].subscriptionId || '',
          revision: matches[0].revision || 1,
          upstreamKey: c.key,
          name: c.name,
          api: c.api,
        },
      ]
    : [];
}
export function sourceEnabled(
  c: PoolCandidate,
  cfg: SourcePoolConfig,
  requireListing = false,
): boolean {
  if (c.demoted || c.origin === 'demoted') return true;
  if (c.legacyUnresolved) return false;
  return sourcesFor(c, cfg.subscriptions).some((ref) =>
    cfg.subscriptions.some(
      (s) =>
        s.enabled &&
        s.subscriptionId === ref.subscriptionId &&
        s.revision === ref.revision &&
        (!requireListing ||
          s.lastListing?.some(
            (x) =>
              x.key === ref.upstreamKey &&
              x.api === ref.api &&
              endpointId(x.api) === endpointId(c.api),
          )),
    ),
  );
}

/** Single admission point: protected demotions first, then round-robin owners. */
export function allocateCandidates(
  input: PoolCandidate[],
  cfg: SourcePoolConfig,
  nowMs: number,
  limit = SOURCE_POOL_POLICY.maxCandidates as number,
) {
  const unique = new Map<string, PoolCandidate>();
  for (const c of input) {
    let u: URL;
    try {
      u = new URL(c.api);
    } catch {
      continue;
    }
    const address = `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    const eviction = cfg.evictions?.[address];
    if (eviction && (eviction.ignored || Date.parse(eviction.retryAt) > nowMs))
      continue;
    const id = endpointId(c.api);
    const old = unique.get(id);
    if (!old)
      unique.set(id, {
        ...c,
        endpointId: id,
        endpointRevision: c.endpointRevision || 1,
        queuedAt: c.queuedAt || new Date(nowMs).toISOString(),
      });
    else
      unique.set(id, {
        ...old,
        aliases: [...new Set([...(old.aliases || []), c.name])],
        sources: [
          ...(old.sources || []),
          ...(c.sources || []).filter(
            (r) =>
              !(old.sources || []).some(
                (x) =>
                  x.subscriptionId === r.subscriptionId &&
                  x.upstreamKey === r.upstreamKey,
              ),
          ),
        ],
      });
  }
  const all = [...unique.values()];
  const protectedItems = all.filter(
    (c) =>
      c.demoted ||
      c.origin === 'demoted' ||
      (c.pinned && sourceEnabled(c, cfg)),
  );
  const selected = protectedItems.slice(0, limit);
  const used = new Set(selected.map((c) => c.endpointId));
  const subscriptions = cfg.subscriptions
    .filter((s) => s.enabled)
    .sort((a, b) => (a.priority || 0) - (b.priority || 0));
  const buckets = subscriptions.map((s) =>
    all
      .filter(
        (c) =>
          !used.has(c.endpointId) &&
          sourcesFor(c, cfg.subscriptions).some(
            (r) =>
              r.subscriptionId === s.subscriptionId &&
              r.revision === s.revision,
          ),
      )
      .sort((a, b) => {
        // A full evaluation lease survives repeated saves. Never-admitted waiters
        // precede previously evaluated waiters, including identical timestamp batches.
        const score = (c: PoolCandidate) => {
          const history = c.playbackHistory || [];
          const rate =
            history.filter((x) => x.passed).length / (history.length || 1);
          const poor = history.length >= 5 && rate < 0.8;
          if (
            !poor &&
            c.lastHeartbeatStatus === 'valid' &&
            c.playbackStatus === 'passed'
          )
            return 0;
          if (!c.admittedAt) return 2;
          return nowMs - Date.parse(c.admittedAt) >=
            SOURCE_POOL_POLICY.rotationMs
            ? 3
            : 1;
        };
        return (
          score(a) - score(b) ||
          (Date.parse(a.lastAdmittedAt || '') || 0) -
            (Date.parse(b.lastAdmittedAt || '') || 0) ||
          a.key.localeCompare(b.key)
        );
      }),
  );
  while (selected.length < limit) {
    let progressed = false;
    for (const bucket of buckets) {
      while (bucket.length && used.has(bucket[0].endpointId)) bucket.shift();
      const c = bucket.shift();
      if (c && selected.length < limit) {
        selected.push(c);
        used.add(c.endpointId);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  // Ambiguous legacy records are preserved, but are never automatically probed.
  for (const c of all)
    if (
      selected.length < limit &&
      !used.has(c.endpointId) &&
      (c.legacyUnresolved ||
        (c.legacyUnresolved === undefined &&
          !c.sources?.length &&
          !sourcesFor(c, cfg.subscriptions).length))
    ) {
      selected.push(c);
      used.add(c.endpointId);
    }
  return {
    pool: selected.map((c) => ({
      ...c,
      admittedAt: c.admittedAt || new Date(nowMs).toISOString(),
      lastAdmittedAt:
        c.lastAdmittedAt && c.admittedAt
          ? c.lastAdmittedAt
          : new Date(nowMs).toISOString(),
      capacityState: undefined,
    })),
    waiting: all
      .filter((c) => !used.has(c.endpointId))
      .map((c) => ({
        ...c,
        admittedAt: undefined,
        capacityState:
          sourceEnabled(c, cfg) || c.legacyUnresolved
            ? ('waiting' as const)
            : ('paused' as const),
      })),
  };
}

export function reconcileSources(
  pool: PoolCandidate[],
  formal: SourceConfigEntry[],
  cfg: SourcePoolConfig,
  fetched: {
    subscriptionId: string;
    sites: { key: string; name: string; api: string; detail?: string }[];
  }[],
  nowMs: number,
  acceptable: (site: {
    key: string;
    name: string;
    api: string;
    detail?: string;
  }) => boolean = () => true,
) {
  const listings = new Map(fetched.map((s) => [s.subscriptionId, s.sites]));
  const next: PoolCandidate[] = [];
  const refresh = (c: SourceConfigEntry & { origin?: string }) => {
    const sources = sourcesFor(c, cfg.subscriptions).flatMap((ref) => {
      const sub = cfg.subscriptions.find(
        (s) => s.subscriptionId === ref.subscriptionId,
      );
      if (!sub) return [];
      const list = listings.get(ref.subscriptionId);
      if (!sub.enabled || !list) return [ref];
      const site = list.find((x) => x.key === ref.upstreamKey);
      if (site && !acceptable(site)) return [];
      if (site?.api === c.api)
        return [
          { ...ref, revision: sub.revision || 1, name: site.name, missing: 0 },
        ];
      if (site || (ref.missing || 0) >= 1) return [];
      return [{ ...ref, missing: 1 }];
    });
    return {
      ...c,
      endpointId: endpointId(c.api),
      endpointRevision: c.endpointRevision || 1,
      sources,
      legacyUnresolved:
        c.legacyUnresolved ??
        (!c.sources?.length && !sourcesFor(c, cfg.subscriptions).length),
    };
  };
  const nextFormal = formal.map(refresh);
  for (const c of pool) {
    const updated = refresh(c) as PoolCandidate;
    updated.missingSyncCount = updated.sources?.some((r) => r.missing) ? 1 : 0;
    if (
      updated.sources?.length ||
      c.demoted ||
      c.origin === 'demoted' ||
      updated.legacyUnresolved
    )
      next.push(updated);
  }
  for (let i = next.length - 1; i >= 0; i--)
    if (nextFormal.some((s) => s.endpointId === next[i].endpointId)) {
      const f = nextFormal.find((s) => s.endpointId === next[i].endpointId);
      if (f) f.sources = [...(f.sources || []), ...(next[i].sources || [])];
      next.splice(i, 1);
    }
  const sorted = [...cfg.subscriptions].sort(
    (a, b) => (a.priority || 0) - (b.priority || 0),
  );
  const occupiedKeys = new Set([...nextFormal, ...next].map((c) => c.key));
  const endpointIndex = new Map<string, SourceConfigEntry>(
    [...nextFormal, ...next].map((c) => [c.endpointId || endpointId(c.api), c]),
  );
  const previousEndpoints = new Map(
    pool.map((c) => [c.endpointId || endpointId(c.api), c]),
  );
  for (const sub of sorted)
    for (const site of listings.get(sub.subscriptionId || '') || []) {
      if (!acceptable(site)) continue;
      const id = endpointId(site.api);
      const ref = {
        subscriptionId: sub.subscriptionId || '',
        revision: sub.revision || 1,
        upstreamKey: site.key,
        name: site.name,
        api: site.api,
      };
      const existing = endpointIndex.get(id);
      if (existing) {
        existing.legacyUnresolved = false;
        existing.sources = [
          ...(existing.sources || []).filter(
            (r) =>
              !(
                r.subscriptionId === ref.subscriptionId &&
                r.upstreamKey === ref.upstreamKey
              ),
          ),
          ref,
        ];
        const preferred = [...(existing.sources || [])]
          .filter((r) =>
            cfg.subscriptions.some(
              (s) =>
                s.enabled &&
                s.subscriptionId === r.subscriptionId &&
                s.revision === r.revision,
            ),
          )
          .sort((a, b) => {
            const rank = (id: string) =>
              cfg.subscriptions.find((s) => s.subscriptionId === id)
                ?.priority || 0;
            return rank(a.subscriptionId) - rank(b.subscriptionId);
          })[0];
        if (
          preferred &&
          existing.api !== preferred.api &&
          !nextFormal.some((s) => s === existing)
        ) {
          resetRequest(existing, preferred.api);
        }
        existing.aliases = [
          ...new Set([...(existing.aliases || []), site.name]),
        ];
        continue;
      }
      const previous = previousEndpoints.get(id);
      let key =
        previous?.key ||
        (occupiedKeys.has(site.key) ? `${site.key}__${id}` : site.key);
      let collision = 0;
      const baseKey = key;
      while (occupiedKeys.has(key)) key = `${baseKey}_${++collision}`;
      occupiedKeys.add(key);
      const candidate: PoolCandidate = {
        ...site,
        key,
        endpointId: id,
        endpointRevision: previous ? (previous.endpointRevision || 1) + 1 : 1,
        from: 'custom',
        origin: sub.name,
        sources: [ref],
        legacyUnresolved: false,
        aliases: [...new Set([...(previous?.aliases || []), site.name])],
        queuedAt: new Date(nowMs).toISOString(),
      };
      next.push(candidate);
      endpointIndex.set(id, candidate);
    }
  const groups = new Map<string, Set<string>>();
  for (const c of [...nextFormal, ...next])
    for (const r of c.sources?.length ? c.sources : [{ upstreamKey: c.key }]) {
      const ids = groups.get(r.upstreamKey) || new Set();
      ids.add(c.endpointId || endpointId(c.api));
      groups.set(r.upstreamKey, ids);
    }
  for (const c of [...nextFormal, ...next])
    c.conflictGroups = c.conflictOverride
      ? c.conflictGroups || []
      : [
          ...new Set(
            (c.sources?.length ? c.sources : [{ upstreamKey: c.key }])
              .filter((r) => (groups.get(r.upstreamKey)?.size || 0) > 1)
              .map((r) => `conflict_${stableId(r.upstreamKey)}`),
          ),
        ];
  for (let i = 0; i < next.length; i++) {
    const c = next[i];
    const ref = [...(c.sources || [])].sort((a, b) => {
      const rank = (id: string) => {
        const s = cfg.subscriptions.find((x) => x.subscriptionId === id);
        return !s?.enabled ? 1e9 : s.priority || 0;
      };
      return rank(a.subscriptionId) - rank(b.subscriptionId);
    })[0];
    if (ref) {
      if (
        c.api !== ref.api &&
        cfg.subscriptions.some(
          (s) =>
            s.enabled &&
            s.subscriptionId === ref.subscriptionId &&
            s.revision === ref.revision,
        )
      )
        resetRequest(c, ref.api);
      c.name = ref.name;
      c.detail =
        cfg.subscriptions
          .find((s) => s.subscriptionId === ref.subscriptionId)
          ?.lastListing?.find((x) => x.key === ref.upstreamKey)?.detail ||
        c.detail;
      c.origin =
        cfg.subscriptions.find((s) => s.subscriptionId === ref.subscriptionId)
          ?.name || c.origin;
    }
  }
  for (const sub of cfg.subscriptions) {
    const own = [...nextFormal, ...next].filter((c) =>
      c.sources?.some((r) => r.subscriptionId === sub.subscriptionId),
    );
    sub.stats = {
      total: sub.lastValidCount ?? sub.lastListing?.length ?? 0,
      filtered: sub.lastListing?.length || 0,
      shared: own.filter((c) => (c.sources?.length || 0) > 1).length,
      conflicts: own.filter((c) => c.conflictGroups?.length).length,
      waiting: 0,
      added: own.filter(
        (c) =>
          ![...pool, ...formal].some(
            (old) => (old.endpointId || endpointId(old.api)) === c.endpointId,
          ),
      ).length,
    };
  }
  return { pool: next, formal: nextFormal };
}

/** Logical inventory includes waiting/paused endpoints; capacity moves are not sync changes. */
export function sourceInventoryChanges(
  before: SourceConfigEntry[],
  after: SourceConfigEntry[],
) {
  const inventory = (items: SourceConfigEntry[]) =>
    new Set(items.map((c) => endpointId(c.api)));
  const bindings = (items: SourceConfigEntry[]) =>
    new Set(
      items.flatMap((c) =>
        (c.sources || []).map((r) =>
          JSON.stringify([endpointId(c.api), r.subscriptionId, r.upstreamKey]),
        ),
      ),
    );
  const difference = (a: Set<string>, b: Set<string>) =>
    [...a].filter((id) => !b.has(id)).length;
  const oldEndpoints = inventory(before),
    newEndpoints = inventory(after);
  const oldBindings = bindings(before),
    newBindings = bindings(after);
  return {
    syncAdded: difference(newEndpoints, oldEndpoints),
    syncRemoved: difference(oldEndpoints, newEndpoints),
    syncBindingsAdded: difference(newBindings, oldBindings),
    syncBindingsRemoved: difference(oldBindings, newBindings),
  };
}
