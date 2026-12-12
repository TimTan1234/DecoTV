/** @jest-environment node */
const { normalizeSourcePoolConfig } = require('../src/lib/source-heartbeat');
const {
  reconcileSources,
  allocateCandidates,
  sourceEnabled,
  sourceInventoryChanges,
  endpointId,
} = require('../src/lib/source-pool-model');
const {
  runSourcePool,
  resolveLegacyCandidate,
  isSourcePoolSyncDue,
  normalizeApiUrl,
} = require('../src/lib/source-pool');
const now = Date.parse('2026-01-01T00:00:00Z');
const day = 86400_000;
const clone = (x) => JSON.parse(JSON.stringify(x));
const site = (key) => ({
  key,
  name: key,
  api: `https://${key}.example.com/api`,
});
const cfg = (names = ['A']) =>
  normalizeSourcePoolConfig({
    enabled: true,
    subscriptions: names.map((name, i) => ({
      name,
      url: `https://sub${i}.example.com/sub`,
      enabled: true,
    })),
  });
function seed(c, lists) {
  c.subscriptions.forEach((s, i) => {
    s.lastListing = lists[i];
    s.nextRetryAt = '2028-01-01';
    s.lastAttemptAt = new Date(now).toISOString();
  });
  const r = reconcileSources(
    [],
    [],
    c,
    c.subscriptions.map((s, i) => ({
      subscriptionId: s.subscriptionId,
      sites: lists[i],
    })),
    now,
  );
  const a = allocateCandidates(r.pool, c, now);
  c.waiting = a.waiting;
  return { SourceConfig: [], SourcePool: a.pool, SourcePoolConfig: c };
}
const response = (sites) => ({
  ok: true,
  text: async () =>
    JSON.stringify({
      api_site: Object.fromEntries(sites.map((s) => [s.key, s])),
    }),
});
const allCandidates = (c) => [
  ...c.SourcePool,
  ...(c.SourcePoolConfig.waiting || []),
];

// These four scenarios are permanent counterparts of the independent acceptance faults.
test.each(['five failures', 'alternating success and failure'])(
  'P0-1 ambiguous old candidates survive %s, JSON saves and restarts',
  async (mode) => {
    const c = cfg(['duplicate', 'duplicate', 'renamed']);
    const old = ['unknown', 'duplicate', 'old-name'].map((origin, i) => ({
      ...site(`legacy${i}`),
      origin,
      from: 'custom',
      playbackHistory: [
        { at: new Date(now).toISOString(), passed: true, speedMbps: 8 },
      ],
      consecutiveValid: 3,
      lastPlaybackAt: new Date(now).toISOString(),
      playbackStatus: 'passed',
      lastHeartbeatStatus: 'valid',
    }));
    let config = { SourceConfig: [], SourcePool: old, SourcePoolConfig: c };
    const probes = jest.fn();
    for (let i = 0; i < 5; i++) {
      const result = await runSourcePool(clone(config), {
        now: new Date(now + i * day),
        forceSync: true,
        syncOnly: true,
        fetchFn: async () =>
          mode === 'alternating success and failure' && i % 2
            ? response([site('other')])
            : { ok: false, status: 503 },
      });
      config = clone(result.config);
      config.SourcePoolConfig = normalizeSourcePoolConfig(
        config.SourcePoolConfig,
      );
      const retained = allCandidates(config).filter((s) =>
        s.key.startsWith('legacy'),
      );
      expect(retained).toHaveLength(3);
      retained.forEach((s, j) => {
        expect(s.legacyUnresolved).toBe(true);
        expect(s.sources).toEqual([]);
        expect(s.playbackHistory).toEqual(old[j].playbackHistory);
        expect(s.lastPlaybackAt).toBe(old[j].lastPlaybackAt);
        expect(s.consecutiveValid).toBe(3);
        expect(sourceEnabled(s, config.SourcePoolConfig)).toBe(false);
      });
      expect(result.summary.syncRemoved).toBe(0);
    }
    config.SourcePoolConfig.subscriptions.forEach((s) => {
      s.enabled = false;
    });
    config = (
      await runSourcePool(clone(config), {
        now: new Date(now + 6 * day),
        probeFn: probes,
      })
    ).config;
    expect(probes).not.toHaveBeenCalled();
    expect(
      allCandidates(config).filter((s) => s.legacyUnresolved),
    ).toHaveLength(3);
    expect(config.SourceConfig).toEqual([]);
  },
);

test('P0-1 empty sources is unresolved, successful exact snapshot binds it without erasing evidence', async () => {
  const c = cfg();
  const old = {
    ...site('legacy'),
    from: 'custom',
    origin: 'old-name',
    sources: [],
    playbackHistory: [{ at: new Date(now).toISOString(), passed: true }],
  };
  let config = { SourceConfig: [], SourcePool: [old], SourcePoolConfig: c };
  config = (
    await runSourcePool(config, {
      now: new Date(now),
      forceSync: true,
      syncOnly: true,
      fetchFn: async () => ({ ok: false, status: 500 }),
    })
  ).config;
  expect(config.SourcePool[0].legacyUnresolved).toBe(true);
  expect(
    resolveLegacyCandidate(config, old.key, c.subscriptions[0].subscriptionId)
      .ok,
  ).toBe(false);
  config.SourcePoolConfig.subscriptions[0].lastListing = [site('legacy')];
  expect(
    resolveLegacyCandidate(config, old.key, c.subscriptions[0].subscriptionId)
      .ok,
  ).toBe(true);
  expect(config.SourcePool[0].playbackHistory).toEqual(old.playbackHistory);
  expect(config.SourcePool[0].legacyUnresolved).toBe(false);
  expect(sourceEnabled(config.SourcePool[0], config.SourcePoolConfig)).toBe(
    true,
  );
  config = (
    await runSourcePool(clone(config), {
      now: new Date(now + day),
      forceSync: true,
      syncOnly: true,
      fetchFn: async () => response([site('legacy')]),
    })
  ).config;
  expect(config.SourcePool).toHaveLength(1);
});

test('P0-1 only successful snapshots advance known source missing confirmation', async () => {
  let config = seed(cfg(), [[site('old'), site('keep')]]);
  for (const [i, success] of [
    true,
    false,
    false,
    false,
    false,
    false,
    true,
  ].entries()) {
    config = (
      await runSourcePool(clone(config), {
        now: new Date(now + i * day),
        forceSync: true,
        syncOnly: true,
        fetchFn: async () =>
          success ? response([site('keep')]) : { ok: false, status: 503 },
      })
    ).config;
    expect(allCandidates(config).some((s) => s.key === 'old')).toBe(i < 6);
    if (i < 6)
      expect(
        allCandidates(config).find((s) => s.key === 'old').sources[0].missing,
      ).toBe(1);
  }
});

test('P1-1 300 candidates have 100% admission AND real probe coverage in seven days across restarts', async () => {
  let config = seed(cfg(), [
    Array.from({ length: 300 }, (_, i) => site(`c${i}`)),
  ]);
  const admitted = new Set(),
    probed = new Set();
  const probeFn = async (s) => {
    probed.add(s.endpointId);
    return { key: s.key, valid: true, playbackStatus: 'unverified' };
  };
  for (let d = 0; d <= 7; d++) {
    // Four real runSourcePool rounds per day; the first round has the exact same
    // queuedAt timestamp for all 300 candidates. JSON simulates process restarts.
    for (let round = 0; round < 4; round++) {
      const t = now + d * day + round * 6 * 3600_000;
      config = (
        await runSourcePool(clone(config), { now: new Date(t), probeFn })
      ).config;
      config.SourcePool.forEach((s) => admitted.add(s.endpointId));
      expect(config.SourcePool).toHaveLength(200);
      expect(allCandidates(config)).toHaveLength(300);
      expect(new Set(allCandidates(config).map((s) => s.endpointId)).size).toBe(
        300,
      );
    }
  }
  expect(admitted.size).toBe(300);
  expect(probed.size).toBe(300);
});

test('P1-1 admission lease prevents repeated saves from ejecting unprobed candidates prematurely', () => {
  let config = seed(cfg(), [
    Array.from({ length: 300 }, (_, i) => site(`c${i}`)),
  ]);
  const original = config.SourcePool.map((s) => s.endpointId);
  for (let i = 1; i < 24; i++) {
    config = clone(config);
    const a = allocateCandidates(
      allCandidates(config),
      config.SourcePoolConfig,
      now + i * 3600_000,
    );
    config.SourcePool = a.pool;
    config.SourcePoolConfig.waiting = a.waiting;
    expect(a.pool.map((s) => s.endpointId)).toEqual(original);
  }
  const a = allocateCandidates(
    allCandidates(config),
    config.SourcePoolConfig,
    now + day,
  );
  expect(a.pool.filter((s) => !original.includes(s.endpointId))).toHaveLength(
    100,
  );
});

test('P1-1 stable quality and protected demotions retain their places during rotation', () => {
  const config = seed(cfg(), [
    Array.from({ length: 300 }, (_, i) => site(`c${i}`)),
  ]);
  const stable = config.SourcePool[0],
    demoted = config.SourcePool[1];
  Object.assign(stable, {
    playbackStatus: 'passed',
    lastHeartbeatStatus: 'valid',
    playbackHistory: Array.from({ length: 5 }, () => ({
      at: new Date(now).toISOString(),
      passed: true,
    })),
  });
  demoted.demoted = true;
  const a = allocateCandidates(
    allCandidates(config),
    config.SourcePoolConfig,
    now + 7 * day,
  );
  expect(a.pool.map((s) => s.key)).toEqual(
    expect.arrayContaining([stable.key, demoted.key]),
  );
  expect(a.pool).toHaveLength(200);
});

test('P1-2 disabling frees A-only capacity, shared endpoints and protected demotions remain; reenable after saves/restart is fair', () => {
  let config = seed(cfg(['A', 'B']), [
    Array.from({ length: 200 }, (_, i) => site(`a${i}`)),
    Array.from({ length: 200 }, (_, i) => site(`b${i}`)),
  ]);
  const c = config.SourcePoolConfig;
  expect(config.SourcePool.filter((s) => s.origin === 'A')).toHaveLength(100);
  c.subscriptions[0].enabled = false;
  const original = clone(allCandidates(config).find((s) => s.origin === 'A'));
  for (let i = 0; i < 5; i++) {
    config = clone(config);
    const r = reconcileSources(
      allCandidates(config),
      [],
      config.SourcePoolConfig,
      [],
      now + i,
    );
    const a = allocateCandidates(r.pool, config.SourcePoolConfig, now + i);
    config.SourcePool = a.pool;
    config.SourcePoolConfig.waiting = a.waiting;
    expect(a.pool.filter((s) => s.origin === 'A')).toHaveLength(0);
    expect(a.pool.filter((s) => s.origin === 'B')).toHaveLength(200);
    expect(a.waiting).toHaveLength(200);
    expect(
      a.waiting.every(
        (s) =>
          s.capacityState === 'paused' &&
          !sourceEnabled(s, config.SourcePoolConfig),
      ),
    ).toBe(true);
    expect(a.waiting.find((s) => s.key === original.key).sources).toEqual(
      original.sources,
    );
  }
  config.SourcePoolConfig.subscriptions[0].enabled = true;
  const a = allocateCandidates(
    allCandidates(clone(config)),
    config.SourcePoolConfig,
    now + day,
  );
  expect(a.pool.filter((s) => s.origin === 'A')).toHaveLength(100);
  expect(a.pool.filter((s) => s.origin === 'B')).toHaveLength(100);
  const shared = seed(cfg(['A', 'B']), [[site('shared')], [site('shared')]]);
  shared.SourcePoolConfig.subscriptions[0].enabled = false;
  const b = allocateCandidates(
    allCandidates(shared),
    shared.SourcePoolConfig,
    now,
  );
  expect(b.pool).toHaveLength(1);
  expect(b.waiting).toEqual([]);
  expect(b.pool[0].sources).toHaveLength(2);
  expect(sourceEnabled(b.pool[0], shared.SourcePoolConfig)).toBe(true);
  b.pool[0].sources.pop();
  b.pool[0].demoted = true;
  expect(
    allocateCandidates(b.pool, shared.SourcePoolConfig, now).pool,
  ).toHaveLength(1);
});

test.each([false, true])(
  'P2-1 actual sync of 100 endpoints replacing 20 reports +20/-20 independently (historical eviction=%s)',
  async (withEviction) => {
    const original = Array.from({ length: 100 }, (_, i) => site(`old${i}`));
    let config = seed(cfg(), [original]);
    config.SourcePool.filter((s) =>
      original.slice(0, 20).some((old) => old.key === s.key),
    ).forEach((s) => {
      s.sources[0].missing = 1;
    });
    if (withEviction)
      config.SourcePoolConfig.evictions = Object.fromEntries(
        config.SourcePool.slice(0, 20).map((candidate) => [
          normalizeApiUrl(candidate.api),
          {
            count: 1,
            retryAt: new Date(now - day).toISOString(),
            candidate: clone(candidate),
          },
        ]),
      );
    const replacement = [
      ...original.slice(20),
      ...Array.from({ length: 20 }, (_, i) => site(`new${i}`)),
    ];
    const r = await runSourcePool(config, {
      now: new Date(now),
      syncOnly: true,
      forceSync: true,
      fetchFn: async () => response(replacement),
    });
    expect(r.config.SourcePool).toHaveLength(100);
    expect(r.summary).toMatchObject({
      syncAdded: 20,
      syncRemoved: 20,
      syncBindingsAdded: 20,
      syncBindingsRemoved: 20,
    });
  },
);

test('P2-1 repeated 300 endpoint sync includes waiting inventory, no spurious additions/removals', async () => {
  const sites = Array.from({ length: 300 }, (_, i) => site(`s${i}`));
  let config = seed(cfg(), [sites]);
  for (let i = 0; i < 3; i++) {
    const r = await runSourcePool(clone(config), {
      now: new Date(now + i * day),
      syncOnly: true,
      forceSync: true,
      fetchFn: async () => response(sites),
    });
    expect(r.summary).toMatchObject({
      syncAdded: 0,
      syncRemoved: 0,
      syncBindingsAdded: 0,
      syncBindingsRemoved: 0,
    });
    expect(r.config.SourcePool).toHaveLength(200);
    expect(r.config.SourcePoolConfig.waiting).toHaveLength(100);
    if (i) expect(r.summary.waitingActivated).toBe(100);
    config = r.config;
  }
});

test('P2-1 shared endpoint binding changes do not masquerade as endpoint additions/deletions', () => {
  const c = cfg(['A', 'B']),
    x = site('x');
  const a = reconcileSources(
    [],
    [],
    c,
    [{ subscriptionId: c.subscriptions[0].subscriptionId, sites: [x] }],
    now,
  );
  const b = reconcileSources(
    a.pool,
    [],
    c,
    [{ subscriptionId: c.subscriptions[1].subscriptionId, sites: [x] }],
    now,
  );
  expect(sourceInventoryChanges(a.pool, b.pool)).toEqual({
    syncAdded: 0,
    syncRemoved: 0,
    syncBindingsAdded: 1,
    syncBindingsRemoved: 0,
  });
  c.subscriptions.shift();
  const d = reconcileSources(b.pool, [], c, [], now);
  expect(sourceInventoryChanges(b.pool, d.pool)).toEqual({
    syncAdded: 0,
    syncRemoved: 0,
    syncBindingsAdded: 0,
    syncBindingsRemoved: 1,
  });
});

test('P2-1 paused and cooling recovery have separate summaries and never count as sync additions', async () => {
  const x = site('paused'),
    y = site('cold');
  let config = seed(cfg(['A', 'B']), [[x], [y]]);
  const cold = config.SourcePool.find((s) => s.key === y.key);
  config.SourcePool = config.SourcePool.filter((s) => s.key !== y.key);
  config.SourcePoolConfig.evictions = {
    [normalizeApiUrl(y.api)]: {
      count: 1,
      retryAt: new Date(now + day).toISOString(),
      candidate: cold,
    },
  };
  config.SourcePoolConfig.subscriptions[0].enabled = false;
  config = (await runSourcePool(config, { now: new Date(now), syncOnly: true }))
    .config;
  expect(config.SourcePoolConfig.waiting[0].capacityState).toBe('paused');
  config.SourcePoolConfig.subscriptions[0].enabled = true;
  const r = await runSourcePool(clone(config), {
    now: new Date(now + day),
    syncOnly: true,
  });
  expect(r.summary).toMatchObject({
    syncAdded: 0,
    syncRemoved: 0,
    pausedRestored: 1,
    coolingRestored: 1,
    waitingActivated: 0,
  });
  const again = await runSourcePool(clone(r.config), {
    now: new Date(now + day + 1000),
    syncOnly: true,
  });
  expect(again.summary).toMatchObject({
    pausedRestored: 0,
    coolingRestored: 0,
  });
  expect(
    new Set(again.config.SourcePool.map((s) => endpointId(s.api))).size,
  ).toBe(2);
});

test('T11 retry is eligible at 15 minutes but default hourly trigger executes at next hour', async () => {
  const r = await runSourcePool(
    { SourceConfig: [], SourcePool: [], SourcePoolConfig: cfg() },
    {
      now: new Date(now),
      forceSync: true,
      syncOnly: true,
      fetchFn: async () => ({ ok: false, status: 503 }),
    },
  );
  expect(r.config.SourcePoolConfig.subscriptions[0].nextRetryAt).toBe(
    new Date(now + 15 * 60_000).toISOString(),
  );
  expect(
    isSourcePoolSyncDue(r.config.SourcePoolConfig, now + 14 * 60_000),
  ).toBe(false);
  expect(
    isSourcePoolSyncDue(r.config.SourcePoolConfig, now + 15 * 60_000),
  ).toBe(true);
  expect(
    isSourcePoolSyncDue(r.config.SourcePoolConfig, now + 60 * 60_000),
  ).toBe(true);
});

test('default startup scheduler remains hourly and does not increase unrelated background work', () => {
  const fs = require('fs');
  const vm = require('vm');
  const intervals = [],
    timeouts = [],
    requests = [];
  const http = {
    get: (url, callback) => {
      requests.push(url);
      callback({ statusCode: 200, on: () => {} });
      return { setTimeout: () => {}, on: () => {}, destroy: () => {} };
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../start.js'), 'utf8'), {
    __dirname: '/isolated',
    process: { env: { HOSTNAME: 'localhost', PORT: '3000' } },
    console: { log: () => {}, error: () => {} },
    require: (name) =>
      name === 'http' ? http : name === 'path' ? require('path') : {},
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    clearInterval: () => {},
    setTimeout: (fn, ms) => {
      timeouts.push({ fn, ms });
    },
  });
  expect(intervals.map((x) => x.ms)).toEqual([1000]);
  intervals[0].fn(); // /login succeeds; readiness polling ends.
  expect(intervals.map((x) => x.ms)).toEqual([1000, 3600_000]);
  expect(timeouts[0].ms).toBe(3000);
  timeouts[0].fn();
  intervals[1].fn();
  expect(requests.filter((url) => url.endsWith('/api/cron'))).toHaveLength(2);
});

test('P0-1 unresolved candidate is rejected even by direct automatic qualification', () => {
  const { isUsableCandidate } = require('../src/lib/source-pool');
  const p = {
    ...site('old'),
    from: 'custom',
    origin: 'unknown',
    legacyUnresolved: true,
    playbackStatus: 'passed',
    lastHeartbeatStatus: 'valid',
    consecutiveValid: 3,
    lastPlaybackAt: new Date(now).toISOString(),
  };
  expect(isUsableCandidate(p, now)).toBe(false);
  expect(isUsableCandidate({ ...p, demoted: true }, now)).toBe(true);
});

test('P0-1 unresolved cooling history survives retention cleanup across failed syncs', async () => {
  const c = cfg();
  const p = {
    ...site('legacy'),
    from: 'custom',
    origin: 'gone',
    sources: [],
    playbackHistory: [{ at: '2020-01-01', passed: true }],
  };
  c.evictions = {
    [normalizeApiUrl(p.api)]: {
      at: new Date(now - 100 * day).toISOString(),
      count: 1,
      retryAt: new Date(now - day).toISOString(),
      candidate: p,
    },
  };
  const r = await runSourcePool(
    { SourceConfig: [], SourcePool: [], SourcePoolConfig: c },
    {
      now: new Date(now),
      syncOnly: true,
      forceSync: true,
      fetchFn: async () => ({ ok: false, status: 500 }),
    },
  );
  const retained = clone(r.config).SourcePoolConfig.evictions[
    normalizeApiUrl(p.api)
  ];
  expect(retained.candidate.legacyUnresolved).toBe(true);
  expect(retained.candidate.playbackHistory).toEqual(p.playbackHistory);
});

test('P1-1 original once-per-day allocation fault now covers all 300 admissions', () => {
  let config = seed(cfg(), [
    Array.from({ length: 300 }, (_, i) => site(`daily${i}`)),
  ]);
  const admitted = new Set(config.SourcePool.map((s) => s.endpointId));
  for (let d = 1; d <= 7; d++) {
    config = clone(config);
    const a = allocateCandidates(
      allCandidates(config),
      config.SourcePoolConfig,
      now + d * day,
    );
    config.SourcePool = a.pool;
    config.SourcePoolConfig.waiting = a.waiting;
    a.pool.forEach((s) => admitted.add(s.endpointId));
    expect(a.pool).toHaveLength(200);
    expect(a.waiting).toHaveLength(100);
  }
  expect(admitted.size).toBe(300);
});

test('P0-1 confirmed legacy protocol change uses normal address-version revalidation', () => {
  const c = cfg();
  const candidate = {
    ...site('legacy'),
    api: 'http://legacy.example.com/api',
    from: 'custom',
    origin: 'unknown',
    sources: [],
    legacyUnresolved: true,
    endpointRevision: 1,
    playbackStatus: 'passed',
    lastPlaybackAt: new Date(now).toISOString(),
    consecutiveValid: 3,
  };
  c.subscriptions[0].lastListing = [site('legacy')];
  const config = {
    SourceConfig: [],
    SourcePool: [candidate],
    SourcePoolConfig: c,
  };
  expect(
    resolveLegacyCandidate(
      config,
      candidate.key,
      c.subscriptions[0].subscriptionId,
    ).ok,
  ).toBe(true);
  expect(config.SourcePool[0]).toMatchObject({
    api: site('legacy').api,
    endpointRevision: 2,
    playbackStatus: 'unverified',
    consecutiveValid: 0,
  });
  expect(config.SourcePool[0].lastPlaybackAt).toBeUndefined();
});
