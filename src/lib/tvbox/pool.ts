import { randomUUID } from 'node:crypto';

import type {
  AdminConfig,
  PoolCandidate,
  SourceConfigEntry,
  SourcePoolConfig,
  SourcePoolSubscription,
} from '../admin.types';
import { normalizeSourcePoolConfig } from '../source-heartbeat';
import {
  allocateCandidates,
  endpointId,
  reconcileCoolingOwners,
  reconcileOwnedFormal,
  sourcesFor,
} from '../source-pool-model';

export type ApprovedSite = NonNullable<
  SourcePoolSubscription['lastListing']
>[number];

export function tvboxInventory(config: AdminConfig) {
  return [
    ...config.SourceConfig.map((source) => ({
      source,
      location: 'formal' as const,
    })),
    ...(config.SourcePool || []).map((source) => ({
      source,
      location: 'candidate' as const,
    })),
    ...(config.SourcePoolConfig?.waiting || []).map((source) => ({
      source,
      location: 'waiting' as const,
    })),
    ...Object.values(config.SourcePoolConfig?.evictions || {}).flatMap(
      ({ candidate }) =>
        candidate ? [{ source: candidate, location: 'cooldown' as const }] : [],
    ),
  ];
}

export function applyTvboxSubscription(
  config: AdminConfig,
  next: SourcePoolSubscription,
  remove: boolean,
  now: number,
) {
  const cfg = normalizeSourcePoolConfig(config.SourcePoolConfig);
  const id = next.subscriptionId;
  if (!id) throw new Error('缺少 TVBox 订阅标识');
  const old = cfg.subscriptions.find((sub) => sub.subscriptionId === id);
  const newSites = remove ? [] : next.lastListing || [];
  const byEndpoint = new Map<string, ApprovedSite[]>();
  for (const site of newSites) {
    const id = endpointId(site.api, true);
    const list = byEndpoint.get(id) || [];
    list.push(site);
    byEndpoint.set(id, list);
  }
  const remaining = new Map(byEndpoint);
  const stagedByKey = new Map<string, PoolCandidate>();
  for (const candidate of [
    ...(config.SourcePool || []),
    ...(cfg.waiting || []),
  ])
    for (const ref of candidate.sources || [])
      if (ref.subscriptionId === id)
        stagedByKey.set(ref.upstreamKey, candidate);

  const update = <T extends SourceConfigEntry & { origin?: string }>(
    source: T,
  ): T => {
    const references = sourcesFor(source, cfg.subscriptions);
    const previous = references.filter((ref) => ref.subscriptionId === id);
    const address = endpointId(source.api, true);
    const sites = remaining.get(address);
    if (!sites && previous.length === 0) return source;
    remaining.delete(address);
    return {
      ...source,
      ...(sites?.length && { legacyUnresolved: false }),
      sources: [
        ...references.filter((ref) => ref.subscriptionId !== id),
        ...(sites || []).map((site) => ({
          subscriptionId: id,
          revision: next.revision || 1,
          upstreamKey: site.key,
          name: site.name,
          api: site.api,
        })),
      ],
      aliases: [
        ...new Set([
          ...(source.aliases || []),
          ...(sites || []).map((site) => site.name),
        ]),
      ],
    };
  };
  const retained = (source: SourceConfigEntry) =>
    !(source.tvboxManaged || source.tvboxBinding) ||
    Boolean(source.sources?.length);
  const formal = config.SourceConfig.map(update);
  const candidates = [...(config.SourcePool || []), ...(cfg.waiting || [])]
    .map(update)
    .filter(retained);
  const occupied = new Set([...formal, ...candidates].map(({ key }) => key));
  const evictions: NonNullable<SourcePoolConfig['evictions']> = {
    ...cfg.evictions,
  };
  for (const [key, entry] of Object.entries(evictions)) {
    if (!entry.candidate) continue;
    const candidate = update(entry.candidate);
    // Keep penalties even when the subscription no longer owns the cooled record.
    evictions[key] = {
      ...entry,
      candidate: retained(candidate) ? candidate : undefined,
    };
    occupied.add(entry.candidate.key);
  }
  for (const [address, sites] of remaining) {
    const site = sites[0];
    const previous = stagedByKey.get(site.key);
    const canReuse = previous?.tvboxManaged && !occupied.has(previous.key);
    const key = canReuse ? previous.key : `tvbox_${randomUUID()}`;
    occupied.add(key);
    const candidate: PoolCandidate = {
      key,
      name: site.name,
      api: site.api,
      from: 'custom',
      origin: next.name,
      tvboxManaged: true,
      tvboxBinding: true,
      subscriptionManaged: true,
      legacyUnresolved: false,
      endpointId: address,
      endpointRevision: canReuse ? (previous.endpointRevision || 1) + 1 : 1,
      // Settings chosen by the operator follow an unshared site to its replacement.
      disabled: canReuse ? previous.disabled : undefined,
      is_adult: canReuse ? previous.is_adult : undefined,
      disable_ad_filter: canReuse ? previous.disable_ad_filter : undefined,
      pinned: canReuse ? previous.pinned : undefined,
      playbackStatus: 'unverified',
      sources: sites.map((item) => ({
        subscriptionId: id,
        revision: next.revision || 1,
        upstreamKey: item.key,
        name: item.name,
        api: item.api,
      })),
    };
    const eviction = evictions[address];
    if (eviction && (eviction.ignored || Date.parse(eviction.retryAt) > now))
      evictions[address] = { ...eviction, candidate };
    else candidates.push(candidate);
  }
  const subscriptions = cfg.subscriptions.flatMap((sub) =>
    sub.subscriptionId !== id ? [sub] : remove ? [] : [next],
  );
  if (!old && !remove) subscriptions.push(next);
  const settings = { ...cfg, subscriptions, evictions };
  reconcileCoolingOwners(settings);
  config.SourceConfig = reconcileOwnedFormal(formal, candidates, settings);
  const { pool, waiting } = allocateCandidates(candidates, settings, now);
  config.SourcePool = pool;
  config.SourcePoolConfig = { ...settings, waiting };
}
