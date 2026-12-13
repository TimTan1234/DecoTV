/** @jest-environment node */
const { applyTvboxSubscription } = require('../src/lib/tvbox/pool');
const { endpointId } = require('../src/lib/source-pool-model');
const { createConfigCommit } = require('../src/lib/source-config-commit');
const {
  isSourcePoolSyncDue,
  isUsableCandidate,
  promoteCandidate,
  runSourcePool,
} = require('../src/lib/source-pool');
const now = Date.parse('2026-01-01T00:00:00Z');
const at = new Date(now).toISOString();
const item = (key, api = 'https://example.org/cms?line=1') => ({
  key,
  api,
  name: '相同名称',
});
const sub = (subscriptionId, lastListing, options = {}) => ({
  subscriptionId,
  lastListing,
  enabled: true,
  name: subscriptionId,
  revision: 1,
  format: 'tvbox',
  url: 'https://cfg.example/root',
  ...options,
});
function initial() {
  return {
    configRevision: 1,
    SourceConfig: [],
    SourcePool: [],
    SourcePoolConfig: {
      enabled: true,
      subscriptions: [],
      waiting: [],
      targetActive: 20,
      syncIntervalHours: 24,
    },
  };
}
const apply = (c, s, remove = false) =>
  applyTvboxSubscription(c, s, remove, now);

test('deduplicates within and across TVBox subscriptions, retaining only the other owner after deletion', () => {
  const config = initial();
  const a = sub('a', [item('a'), item('a2')]);
  const b = sub('b', [item('b')]);
  apply(config, a);
  apply(config, b);
  expect(config.SourcePool).toHaveLength(1);
  expect(config.SourcePool[0].sources).toHaveLength(3);
  apply(config, a, true);
  expect(config.SourcePool[0].sources).toEqual([
    expect.objectContaining({ subscriptionId: 'b' }),
  ]);
  apply(config, b, true);
  expect(config.SourcePool).toHaveLength(0);
});

test('never renames, enables, or deletes a formal or manual endpoint when linking ownership', () => {
  const config = initial();
  config.SourceConfig = [
    {
      ...item('manual'),
      name: '我的来源',
      from: 'custom',
      disabled: true,
      is_adult: true,
      disable_ad_filter: true,
      pinned: true,
    },
  ];
  const source = { ...config.SourceConfig[0] };
  const a = sub('a', [item('a')]);
  apply(config, a);
  expect(config.SourcePool).toHaveLength(0);
  expect(config.SourceConfig[0]).toMatchObject(source);
  apply(config, a, true);
  expect(config.SourceConfig[0]).toMatchObject({ ...source, sources: [] });
});

test('same name with different query, scheme or slash remains distinct, including waiting records', () => {
  const config = initial();
  apply(
    config,
    sub(
      'a',
      [
        item('a'),
        item('b', 'https://example.org/cms/?line=1'),
        item('c', 'http://example.org/cms?line=1'),
        item('d', 'https://example.org/cms?line=2'),
      ],
      { enabled: false },
    ),
  );
  expect(config.SourcePool).toHaveLength(0);
  expect(config.SourcePoolConfig.waiting).toHaveLength(4);
  expect(
    new Set(
      config.SourcePoolConfig.waiting.map((site) => endpointId(site.api, true)),
    ).size,
  ).toBe(4);
  apply(config, sub('b', [item('e')]));
  expect(config.SourcePool).toHaveLength(1);
  expect(config.SourcePoolConfig.waiting).toHaveLength(3);
  expect(config.SourcePool[0].sources).toHaveLength(2);
});

test('revisions protect endpoint changes and reset old health/playback while preserving operator settings', async () => {
  const config = initial();
  apply(config, sub('a', [item('a')]));
  Object.assign(config.SourcePool[0], {
    disabled: true,
    pinned: true,
    playbackStatus: 'passed',
    lastPlaybackAt: at,
    lastHeartbeatStatus: 'valid',
    tvboxPlaybackVerifiedAt: at,
    qualitySamples: [1],
  });
  const previous = structuredClone(config);
  const key = config.SourcePool[0].key;
  apply(
    config,
    sub('a', [item('a', 'https://example.org/cms?line=2')], { revision: 2 }),
  );
  const save = createConfigCommit(
    async () => previous,
    async (next) => next,
    () => {},
  );
  const committed = await save(config);
  const source = committed.SourcePool[0];
  expect(source).toMatchObject({
    key,
    endpointRevision: 2,
    disabled: true,
    pinned: true,
    playbackStatus: 'unverified',
  });
  expect(source.lastPlaybackAt).toBeUndefined();
  expect(source.tvboxPlaybackVerifiedAt).toBeUndefined();
  expect(source.lastHeartbeatStatus).toBeUndefined();
  expect(isUsableCandidate(source, now)).toBe(false);
});

test('old in-flight endpoint probe is discarded after a TVBox refresh', async () => {
  const before = initial();
  apply(before, sub('a', [item('a')]));
  const after = structuredClone(before);
  apply(
    after,
    sub('a', [item('a', 'https://example.org/cms?line=2')], { revision: 2 }),
  );
  let reads = 0;
  const result = await runSourcePool(before, {
    now: new Date(now),
    getLatestConfig: async () => (++reads === 1 ? before : after),
    probeFn: async (source) => ({
      key: source.key,
      valid: true,
      status: 'valid',
      playbackStatus: 'passed',
    }),
  });
  expect(result.summary.discarded).toBe(1);
  expect(result.config.SourcePool[0].playbackStatus).toBe('unverified');
  expect(result.config.SourcePool[0].lastHeartbeatAt).toBeUndefined();
});

test('TVBox skips legacy auto-sync and media samples cannot authorize promotion', async () => {
  const config = initial();
  apply(config, sub('tv', [item('a')]));
  expect(isSourcePoolSyncDue(config.SourcePoolConfig, now)).toBe(false);
  config.SourcePoolConfig.subscriptions.push({
    name: 'old',
    url: 'https://legacy.example/root',
    enabled: true,
  });
  expect(isSourcePoolSyncDue(config.SourcePoolConfig, now)).toBe(true);
  const fetchFn = jest.fn(async () =>
    Response.json({ api_site: { old: { api: 'https://legacy.example/cms' } } }),
  );
  const result = await runSourcePool(config, {
    now: new Date(now),
    forceSync: true,
    syncOnly: true,
    fetchFn,
  });
  expect(fetchFn).toHaveBeenCalledWith(
    'https://legacy.example/root',
    expect.anything(),
  );
  expect(fetchFn).toHaveBeenCalledTimes(1);
  const source = result.config.SourcePool.find((entry) => entry.tvboxManaged);
  expect(promoteCandidate(result.config, source.key).ok).toBe(false);
  expect(
    isUsableCandidate(
      {
        ...source,
        playbackStatus: 'passed',
        lastPlaybackAt: at,
        lastHeartbeatStatus: 'valid',
        consecutiveValid: 5,
      },
      now,
    ),
  ).toBe(false);
});

test('an active TVBox owner schedules a paused legacy endpoint without inheriting legacy playback qualification', () => {
  const config = initial();
  config.SourcePoolConfig.subscriptions = [
    {
      ...sub('legacy', [item('legacy')], { enabled: false }),
      format: 'decotv',
    },
  ];
  config.SourcePoolConfig.waiting = [
    {
      ...item('legacy'),
      origin: 'legacy',
      from: 'custom',
      sources: [
        {
          subscriptionId: 'legacy',
          upstreamKey: 'legacy',
          revision: 1,
          ...item('legacy'),
        },
      ],
      playbackStatus: 'passed',
      lastPlaybackAt: at,
      lastHeartbeatStatus: 'valid',
      consecutiveValid: 4,
    },
  ];
  apply(config, sub('tv', [item('tv')]));
  expect(config.SourcePoolConfig.waiting).toEqual([]);
  expect(config.SourcePool).toHaveLength(1);
  expect(config.SourcePool[0]).toMatchObject({
    tvboxManaged: true,
    playbackStatus: 'unverified',
  });
  expect(config.SourcePool[0].sources).toHaveLength(2);
  expect(isUsableCandidate(config.SourcePool[0], now)).toBe(false);
});

test('re-importing an ignored endpoint keeps its cooldown and ownership without granting capacity', () => {
  const config = initial();
  const api = item('a').api;
  const identity = endpointId(api, true);
  config.SourcePoolConfig.evictions = {
    [identity]: { count: 1, ignored: true, retryAt: at },
  };
  apply(config, sub('tv', [item('a')]));
  expect(config.SourcePool).toHaveLength(0);
  expect(config.SourcePoolConfig.evictions[identity]).toMatchObject({
    ignored: true,
    candidate: {
      api,
      sources: [expect.objectContaining({ subscriptionId: 'tv' })],
    },
  });
});

function resync(config, owners, files = []) {
  const {
    reconcileSources,
    allocateCandidates,
  } = require('../src/lib/source-pool-model');
  const cfg = { ...config.SourcePoolConfig, subscriptions: owners };
  const reconciled = reconcileSources(
    [...(config.SourcePool || []), ...(cfg.waiting || [])],
    config.SourceConfig,
    cfg,
    files,
    now,
  );
  const { pool, waiting } = allocateCandidates(reconciled.pool, cfg, now);
  config.SourcePool = pool;
  config.SourceConfig = reconciled.formal;
  config.SourcePoolConfig = { ...cfg, waiting };
}

test.each([true, false])(
  'mixed ownership in both import orders (legacy first: %s)',
  (legacyFirst) => {
    const config = initial();
    const legacy = sub('legacy', [item('legacy')], { format: 'decotv' });
    const tv = sub('tv', [item('tv')]);
    if (legacyFirst)
      resync(
        config,
        [legacy],
        [{ subscriptionId: 'legacy', sites: legacy.lastListing }],
      );
    apply(config, tv);
    if (!legacyFirst)
      resync(
        config,
        [tv, legacy],
        [{ subscriptionId: 'legacy', sites: legacy.lastListing }],
      );
    expect(config.SourcePool).toHaveLength(1);
    const identity = config.SourcePool[0].key;
    expect(config.SourcePool[0]).toMatchObject({
      tvboxBinding: true,
      tvboxManaged: false,
      sources: expect.arrayContaining([
        expect.objectContaining({ subscriptionId: 'tv' }),
        expect.objectContaining({ subscriptionId: 'legacy' }),
      ]),
    });
    Object.assign(config.SourcePool[0], {
      playbackStatus: 'passed',
      lastPlaybackAt: at,
      lastHeartbeatStatus: 'valid',
      consecutiveValid: 4,
    });
    resync(config, [tv, { ...legacy, enabled: false }]);
    expect(config.SourcePool[0]).toMatchObject({
      key: identity,
      tvboxManaged: true,
      playbackStatus: 'unverified',
    });
    expect(isUsableCandidate(config.SourcePool[0], now)).toBe(false);
    resync(config, [tv, legacy]);
    expect(config.SourcePool[0]).toMatchObject({
      key: identity,
      tvboxManaged: false,
    });
    apply(config, tv, true);
    expect(config.SourcePool[0]).toMatchObject({
      key: identity,
      sources: [expect.objectContaining({ subscriptionId: 'legacy' })],
    });
    resync(config, []);
    expect(config.SourcePool).toHaveLength(0);
  },
);

test('legacy sync attaches to a cooled TVBox candidate and retains its penalty and shared mapping', () => {
  const config = initial();
  const tv = sub('tv', [item('tv')]);
  const api = tv.lastListing[0].api;
  const key = endpointId(api, true);
  config.SourcePoolConfig.evictions = {
    [key]: { ignored: true, count: 2, retryAt: at },
  };
  apply(config, tv);
  const legacy = sub('legacy', [item('legacy')], { format: 'decotv' });
  resync(
    config,
    [tv, legacy],
    [{ subscriptionId: 'legacy', sites: legacy.lastListing }],
  );
  expect(config.SourcePool).toEqual([]);
  expect(config.SourcePoolConfig.evictions[key]).toMatchObject({
    ignored: true,
    count: 2,
    candidate: {
      tvboxManaged: false,
      sources: expect.arrayContaining([
        expect.objectContaining({ subscriptionId: 'tv' }),
        expect.objectContaining({ subscriptionId: 'legacy' }),
      ]),
    },
  });
  apply(config, tv, true);
  expect(config.SourcePoolConfig.evictions[key].candidate.sources).toEqual([
    expect.objectContaining({ subscriptionId: 'legacy' }),
  ]);
});

test('a legacy promoted mixed record returns to pending trial upon losing its legacy owner', () => {
  const config = initial();
  const legacy = sub('legacy', [item('legacy')], { format: 'decotv' });
  resync(
    config,
    [legacy],
    [{ subscriptionId: 'legacy', sites: legacy.lastListing }],
  );
  const { key } = config.SourcePool[0];
  expect(promoteCandidate(config, key).ok).toBe(true);
  apply(config, sub('tv', [item('tv')]));
  expect(config.SourceConfig).toHaveLength(1);
  resync(config, [
    config.SourcePoolConfig.subscriptions.find(
      (entry) => entry.subscriptionId === 'tv',
    ),
  ]);
  expect(config.SourceConfig).toEqual([]);
  expect(config.SourcePool[0]).toMatchObject({
    key,
    tvboxManaged: true,
    playbackStatus: 'unverified',
  });
});

test('a skipped local health check preserves existing failure and playback evidence', async () => {
  const config = initial();
  apply(config, sub('tv', [item('tv')]));
  Object.assign(config.SourcePool[0], {
    heartbeatFailCount: 2,
    lastHeartbeatAt: at,
    lastHeartbeatStatus: 'invalid',
  });
  const result = await runSourcePool(config, {
    now: new Date(now + 60_000),
    probeFn: async (source) => ({
      key: source.key,
      skipped: true,
      valid: false,
      status: 'skipped',
    }),
  });
  expect(result.config.SourcePool[0]).toMatchObject({
    heartbeatFailCount: 2,
    lastHeartbeatAt: at,
  });
  expect(result.summary.prunedKeys).toEqual([]);
});

test('a TVBox address change splits a mixed endpoint without transferring legacy evidence or matching a nearby path', () => {
  const config = initial();
  const legacy = sub('legacy', [item('legacy')], { format: 'decotv' });
  resync(
    config,
    [legacy],
    [{ subscriptionId: 'legacy', sites: legacy.lastListing }],
  );
  apply(config, sub('tv', [item('tv')]));
  const original = config.SourcePool[0];
  Object.assign(original, {
    playbackStatus: 'passed',
    lastPlaybackAt: at,
    lastHeartbeatStatus: 'valid',
    consecutiveValid: 3,
  });
  const changed = 'https://example.org/cms/?line=2';
  apply(config, sub('tv', [item('tv', changed)], { revision: 2 }));
  expect(config.SourcePool).toHaveLength(2);
  expect(config.SourcePool.find((c) => c.key === original.key)).toMatchObject({
    tvboxManaged: false,
    lastPlaybackAt: at,
    sources: [expect.objectContaining({ subscriptionId: 'legacy' })],
  });
  const replacement = config.SourcePool.find((c) => c.api === changed);
  expect(replacement).toMatchObject({
    tvboxManaged: true,
    playbackStatus: 'unverified',
  });
  expect(replacement.lastPlaybackAt).toBeUndefined();
});

test('disabling the last TVBox owner invalidates its proof and re-enabling requires a new trial', () => {
  const config = initial();
  const tv = sub('tv', [item('tv')]);
  apply(config, tv);
  const c = config.SourcePool[0];
  c.tvboxPlaybackEvidence = {
    candidateKey: c.key,
    result: 'passed',
    endpointId: c.endpointId,
    endpointRevision: c.endpointRevision,
    verifiedAt: at,
    expiresAt: new Date(now + 1000).toISOString(),
  };
  apply(config, { ...tv, enabled: false, revision: 2 });
  expect(config.SourcePool).toHaveLength(0);
  expect(
    config.SourcePoolConfig.waiting[0].tvboxPlaybackEvidence,
  ).toBeUndefined();
  apply(config, { ...tv, revision: 3 });
  expect(config.SourcePool[0].key).toBe(c.key);
  expect(config.SourcePool[0].endpointRevision).toBeGreaterThan(
    c.endpointRevision,
  );
  expect(isUsableCandidate(config.SourcePool[0], now)).toBe(false);
});
