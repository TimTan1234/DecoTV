import SHA256 from 'crypto-js/sha256';

import type {
  PoolCandidate,
  SourceConfigEntry,
  SourcePoolConfig,
  SourcePoolSubscription,
} from './admin.types';
import { SOURCE_POOL_POLICY } from './source-pool-policy';
import { tvboxAdmissionCurrent } from './tvbox/playback-evidence';

/** Stable, browser-safe identity; full canonical address remains the equality check. */
export function stableId(value: string): string {
  return SHA256(value).toString();
}

export function endpointId(api: string, exact = false): string {
  let u: URL;
  try {
    u = new URL(api);
  } catch {
    return `invalid_${stableId(api)}`;
  }
  u.hash = '';
  return `ep_${stableId(exact ? u.href : poolEvictionKey(api))}`;
}
export function poolEvictionKey(api: string, tvboxManaged?: boolean): string {
  if (tvboxManaged) return endpointId(api, true);
  try {
    const url = new URL(api.trim());
    return `${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  } catch {
    return api.trim().toLowerCase();
  }
}

function resetRequest(source: SourceConfigEntry, api: string): void {
  Object.assign(source, {
    api,
    endpointRevision: (source.endpointRevision || 1) + 1,
    playbackStatus: 'unverified',
    lastPlaybackAt: undefined,
    tvboxPlaybackVerifiedAt: undefined,
    tvboxPlaybackEvidence: undefined,
    lastHeartbeatMessage: undefined,
    lastHeartbeatLatencyMs: undefined,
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
  const matches = subs.filter(
    (s) => s.format !== 'tvbox' && s.name === c.origin,
  );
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
function hasExactBinding(
  c: SourceConfigEntry,
  subscriptions: SourcePoolSubscription[],
) {
  return (
    c.tvboxBinding ||
    c.tvboxManaged ||
    c.sources?.some((ref) =>
      subscriptions.some(
        (sub) =>
          sub.format === 'tvbox' && sub.subscriptionId === ref.subscriptionId,
      ),
    )
  );
}

function sameEndpoint(
  a: SourceConfigEntry,
  b: SourceConfigEntry,
  subscriptions: SourcePoolSubscription[],
) {
  const exact =
    hasExactBinding(a, subscriptions) || hasExactBinding(b, subscriptions);
  return endpointId(a.api, exact) === endpointId(b.api, exact);
}

export function activeSourceOwners(
  c: SourceConfigEntry & { origin?: string },
  cfg: SourcePoolConfig,
  requireListing = false,
) {
  return sourcesFor(c, cfg.subscriptions).flatMap((ref) => {
    const owner = cfg.subscriptions.find(
      (sub) =>
        sub.enabled &&
        sub.subscriptionId === ref.subscriptionId &&
        sub.revision === ref.revision,
    );
    if (!owner) return [];
    if (
      (requireListing || owner.format === 'tvbox') &&
      !owner.lastListing?.some(
        (site) =>
          site.key === ref.upstreamKey &&
          site.api === ref.api &&
          endpointId(site.api, owner.format === 'tvbox') ===
            endpointId(c.api, owner.format === 'tvbox'),
      )
    )
      return [];
    return [owner];
  });
}

export function sourceEnabled(
  c: PoolCandidate,
  cfg: SourcePoolConfig,
  requireListing = false,
): boolean {
  if (c.demoted || c.origin === 'demoted')
    return (
      !c.tvboxBinding || activeSourceOwners(c, cfg, requireListing).length > 0
    );
  return (
    !c.legacyUnresolved && activeSourceOwners(c, cfg, requireListing).length > 0
  );
}

/** Ownership may change without changing the canonical request address. */
export function reconcileSourceOwnership<
  T extends SourceConfigEntry & { origin?: string },
>(source: T, cfg: SourcePoolConfig, formal = false): T {
  if (!hasExactBinding(source, cfg.subscriptions)) return source;
  if (
    formal &&
    !source.subscriptionManaged &&
    !source.addedByPool &&
    !source.tvboxManaged
  )
    return source; // Independent, manually configured source.
  const owners = activeSourceOwners(source, cfg);
  const tvbox = !owners.some((owner) => owner.format !== 'tvbox');
  const hasTvboxOwner = owners.some((owner) => owner.format === 'tvbox');
  const next = {
    ...source,
    tvboxBinding: true,
    subscriptionManaged: true,
    tvboxManaged: tvbox,
    subscriptionSuspended:
      formal &&
      (!owners.length ||
        (tvbox && (!source.tvboxManaged || source.subscriptionSuspended))),
    endpointId: endpointId(source.api, true),
  };
  if (
    (!source.tvboxManaged &&
      tvbox &&
      !tvboxAdmissionCurrent(source, Date.now())) ||
    (tvbox && !owners.length && source.tvboxPlaybackEvidence)
  ) {
    resetRequest(next, source.api);
  }
  if (!hasTvboxOwner) {
    next.tvboxPlaybackEvidence = undefined;
    next.tvboxPlaybackVerifiedAt = undefined;
  }
  return next;
}

export function reconcileOwnedFormal(
  formal: SourceConfigEntry[],
  pool: PoolCandidate[],
  cfg: SourcePoolConfig,
) {
  return formal.flatMap((source) => {
    const next = reconcileSourceOwnership(source, cfg, true);
    if (
      next.subscriptionSuspended &&
      next.tvboxManaged &&
      activeSourceOwners(next, cfg).length &&
      !tvboxAdmissionCurrent(next, Date.now())
    ) {
      pool.push({ ...next, subscriptionSuspended: false, origin: 'TVBox' });
      return [];
    }
    return [
      next.subscriptionSuspended && activeSourceOwners(next, cfg).length
        ? { ...next, subscriptionSuspended: false }
        : next,
    ];
  });
}

export function reconcileCoolingOwners(cfg: SourcePoolConfig) {
  const entries = cfg.evictions || {};
  cfg.evictions = Object.fromEntries(
    Object.entries(entries).map(([key, record]) => {
      if (!record.candidate) return [key, record];
      const candidate = {
        ...record.candidate,
        sources: sourcesFor(record.candidate, cfg.subscriptions).filter((ref) =>
          cfg.subscriptions.some(
            (sub) => sub.subscriptionId === ref.subscriptionId,
          ),
        ),
      };
      const next = reconcileSourceOwnership(candidate, cfg);
      return [
        poolEvictionKey(next.api, next.tvboxBinding || next.tvboxManaged),
        {
          ...record,
          candidate:
            next.tvboxBinding && !next.sources?.length ? undefined : next,
        },
      ];
    }),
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
    const id = endpointId(c.api, hasExactBinding(c, cfg.subscriptions));
    if (id.startsWith('invalid_')) continue;
    const eviction =
      cfg.evictions?.[
        poolEvictionKey(c.api, c.tvboxBinding || c.tvboxManaged)
      ] ?? cfg.evictions?.[poolEvictionKey(c.api, c.tvboxManaged)];
    if (eviction && (eviction.ignored || Date.parse(eviction.retryAt) > nowMs))
      continue;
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
  const all = [...unique.values()].map((source) =>
    reconcileSourceOwnership(source, cfg),
  );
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
          sourceEnabled(c, cfg) &&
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
      endpointId: endpointId(c.api, hasExactBinding(c, cfg.subscriptions)),
      endpointRevision: c.endpointRevision || 1,
      sources,
      legacyUnresolved:
        c.legacyUnresolved ??
        (!c.sources?.length && !sourcesFor(c, cfg.subscriptions).length),
    };
  };
  const nextFormal: SourceConfigEntry[] = formal.map(refresh);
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
    if (nextFormal.some((s) => sameEndpoint(s, next[i], cfg.subscriptions))) {
      const f = nextFormal.find((s) =>
        sameEndpoint(s, next[i], cfg.subscriptions),
      );
      if (f) f.sources = [...(f.sources || []), ...(next[i].sources || [])];
      next.splice(i, 1);
    }
  const cooled = Object.values(cfg.evictions || {}).flatMap((record) => {
    if (!record.candidate) return [];
    record.candidate = refresh(record.candidate) as PoolCandidate;
    return [record.candidate];
  });
  const sorted = [...cfg.subscriptions].sort(
    (a, b) => (a.priority || 0) - (b.priority || 0),
  );
  const occupiedKeys = new Set(
    [...cooled, ...nextFormal, ...next].map((c) => c.key),
  );
  const endpointIndex = new Map<string, SourceConfigEntry>(
    [...cooled, ...next, ...nextFormal].map((c) => [
      c.endpointId || endpointId(c.api),
      c,
    ]),
  );
  const exactIndex = new Map(
    [...cooled, ...next, ...nextFormal].map((c) => [
      endpointId(c.api, true),
      c,
    ]),
  );
  const previousEndpoints = new Map(
    pool.map((c) => [
      endpointId(c.api, hasExactBinding(c, cfg.subscriptions)),
      c,
    ]),
  );
  for (const sub of sorted)
    for (const site of listings.get(sub.subscriptionId || '') || []) {
      if (!acceptable(site)) continue;
      const exact = sub.format === 'tvbox';
      const id = endpointId(site.api, exact);
      const ref = {
        subscriptionId: sub.subscriptionId || '',
        revision: sub.revision || 1,
        upstreamKey: site.key,
        name: site.name,
        api: site.api,
      };
      const existing =
        exactIndex.get(endpointId(site.api, true)) ||
        (!exact ? endpointIndex.get(id) : undefined);
      const compatible =
        existing &&
        (!hasExactBinding(existing, cfg.subscriptions) ||
          endpointId(existing.api, true) === endpointId(site.api, true));
      if (compatible && existing) {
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
          !hasExactBinding(existing, cfg.subscriptions) &&
          !nextFormal.includes(existing) &&
          !cooled.includes(existing as PoolCandidate)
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
        ...(sub.format === 'tvbox' && {
          tvboxManaged: true,
          playbackStatus: 'unverified' as const,
        }),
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
      exactIndex.set(endpointId(site.api, true), candidate);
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
        !hasExactBinding(c, cfg.subscriptions) &&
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
  reconcileCoolingOwners(cfg);
  const ownedFormal = reconcileOwnedFormal(nextFormal, next, cfg);
  return {
    pool: next.map((source) => reconcileSourceOwnership(source, cfg)),
    formal: ownedFormal,
  };
}

/** Logical inventory includes waiting/paused endpoints; capacity moves are not sync changes. */
export function sourceInventoryChanges(
  before: SourceConfigEntry[],
  after: SourceConfigEntry[],
) {
  const inventory = (items: SourceConfigEntry[]) =>
    new Set(items.map((c) => endpointId(c.api, c.tvboxManaged)));
  const bindings = (items: SourceConfigEntry[]) =>
    new Set(
      items.flatMap((c) =>
        (c.sources || []).map((r) =>
          JSON.stringify([
            endpointId(c.api, c.tvboxManaged),
            r.subscriptionId,
            r.upstreamKey,
          ]),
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
