/** @jest-environment node */
const {
  normalizeSourcePoolConfig,
  recordPlaybackEvidence,
} = require('../src/lib/source-heartbeat');
const {
  reconcileSources,
  allocateCandidates,
  sourceEnabled,
  endpointId,
} = require('../src/lib/source-pool-model');
const {
  managePoolRecord,
  confirmSubscriptionSnapshot,
  runSourcePool,
  normalizeApiUrl,
} = require('../src/lib/source-pool');
const now = Date.parse('2026-01-01T00:00:00Z');
const site = (key, api = `https://${key}.example.com/api`) => ({
  key,
  name: key,
  api,
});
const cfg = (names = ['A', 'B']) =>
  normalizeSourcePoolConfig({
    enabled: true,
    subscriptions: names.map((name) => ({
      name,
      url: `https://${name.toLowerCase()}.example.com/sub`,
      enabled: true,
    })),
  });
const fetches = (c, lists) =>
  c.subscriptions.map((s, i) => ({
    subscriptionId: s.subscriptionId,
    sites: lists[i] || [],
  }));
test('T04 108 main and four conflicting endpoints are all retained with stable keys', () => {
  const c = cfg();
  const main = Array.from({ length: 108 }, (_, i) => site(`s${i}`));
  const alternate = main
    .slice(0, 4)
    .map((s, i) => site(s.key, `https://alternate${i}.example.com/api`));
  const r = reconcileSources([], [], c, fetches(c, [main, alternate]), now);
  expect(r.pool).toHaveLength(112);
  expect(new Set(r.pool.map((x) => x.key)).size).toBe(112);
  expect(r.pool.filter((x) => x.conflictGroups.length)).toHaveLength(8);
  const again = reconcileSources(
    JSON.parse(JSON.stringify(r.pool)),
    [],
    c,
    fetches(c, [main, alternate]),
    now,
  );
  expect(again.pool.map((x) => x.key)).toEqual(r.pool.map((x) => x.key));
});
test('T04 shared endpoint aliases survive rename and deletion without losing evidence', () => {
  const c = cfg();
  const a = site('x'),
    b = { ...a, key: 'alias', name: 'Alias' };
  let r = reconcileSources([], [], c, fetches(c, [[a], [b]]), now);
  r.pool[0].consecutiveValid = 3;
  expect(r.pool).toHaveLength(1);
  expect(r.pool[0].sources).toHaveLength(2);
  expect(r.pool[0].aliases).toContain('Alias');
  c.subscriptions[0].name = 'Renamed';
  r = reconcileSources(r.pool, [], c, [], now);
  expect(r.pool[0].sources).toHaveLength(2);
  c.subscriptions.shift();
  r = reconcileSources(r.pool, [], c, [], now);
  expect(r.pool).toHaveLength(1);
  expect(r.pool[0].sources).toHaveLength(1);
  expect(r.pool[0].consecutiveValid).toBe(3);
});
test('T01 changing one mapping preserves another origin and new address has no evidence', () => {
  const c = cfg();
  const x = site('x'),
    y = site('x', 'https://y.example.com/api');
  let r = reconcileSources([], [], c, fetches(c, [[x], [x]]), now);
  r.pool[0].consecutiveValid = 8;
  r.pool[0].lastPlaybackAt = new Date(now).toISOString();
  r = reconcileSources(r.pool, [], c, fetches(c, [[y], [x]]), now);
  expect(r.pool).toHaveLength(2);
  expect(r.pool.find((s) => s.api === y.api).lastPlaybackAt).toBeUndefined();
  expect(r.pool.find((s) => s.api === x.api).sources).toHaveLength(1);
});
test('T13 first admission round robins 150/100/80/50 into 50 each', () => {
  const c = cfg(['A', 'B', 'C', 'D']);
  const lists = [150, 100, 80, 50].map((n, j) =>
    Array.from({ length: n }, (_, i) => site(`s${j}_${i}`)),
  );
  const r = reconcileSources([], [], c, fetches(c, lists), now);
  const a = allocateCandidates(r.pool, c, now);
  expect(a.pool).toHaveLength(200);
  expect(a.waiting).toHaveLength(180);
  expect(
    c.subscriptions.map(
      (s) =>
        a.pool.filter((p) =>
          p.sources.some((r) => r.subscriptionId === s.subscriptionId),
        ).length,
    ),
  ).toEqual([50, 50, 50, 50]);
});
test('T13 old unverified candidates rotate for a new subscription, protected demotions remain', () => {
  const c = cfg();
  const lists = [
    Array.from({ length: 200 }, (_, i) => site(`a${i}`)),
    [site('new')],
  ];
  let r = reconcileSources([], [], c, fetches(c, [lists[0], []]), now);
  let a = allocateCandidates(r.pool, c, now);
  a.pool[0].demoted = true;
  r = reconcileSources(a.pool, [], c, fetches(c, lists), now + 2 * 86400_000);
  a = allocateCandidates(r.pool, c, now + 2 * 86400_000);
  expect(a.pool).toHaveLength(200);
  expect(a.pool.some((p) => p.key === 'new')).toBe(true);
  expect(a.pool.some((p) => p.demoted)).toBe(true);
});
test('T03 full pool manual recovery enters waiting, ignore is global and idempotent', () => {
  const c = cfg();
  const r = reconcileSources(
    [],
    [],
    c,
    fetches(c, [Array.from({ length: 201 }, (_, i) => site(`x${i}`)), []]),
    now,
  );
  const a = allocateCandidates(r.pool, c, now);
  c.waiting = a.waiting;
  const config = { SourceConfig: [], SourcePool: a.pool, SourcePoolConfig: c };
  const key = a.waiting[0].key;
  expect(managePoolRecord(config, key, 'ignore', now).ok).toBe(true);
  expect(managePoolRecord(config, key, 'ignore', now).ok).toBe(true);
  expect(managePoolRecord(config, key, 'restore', now).ok).toBe(false);
  expect(managePoolRecord(config, key, 'unignore', now).ok).toBe(true);
  expect(config.SourcePool).toHaveLength(200);
  expect(config.SourcePoolConfig.waiting).toHaveLength(1);
});
test('T03 recovery requires latest successful listing but demoted source is independent', () => {
  const c = cfg();
  const r = reconcileSources([], [], c, fetches(c, [[site('x')], []]), now);
  const p = r.pool[0];
  c.subscriptions[0].lastListing = [];
  expect(sourceEnabled(p, c, true)).toBe(false);
  expect(sourceEnabled({ ...p, demoted: true }, c, true)).toBe(true);
});
test('T02 snapshot confirmation binds snapshot id and explicit empty clears ordinary candidates', () => {
  const c = cfg();
  const r = reconcileSources([], [], c, fetches(c, [[site('x')], []]), now);
  c.subscriptions[0].pendingSnapshot = {
    id: 'snapshot',
    at: new Date(now).toISOString(),
    sites: [],
  };
  const config = { SourceConfig: [], SourcePool: r.pool, SourcePoolConfig: c };
  expect(
    confirmSubscriptionSnapshot(
      config,
      c.subscriptions[0].subscriptionId,
      'stale',
      now,
    ).ok,
  ).toBe(false);
  expect(
    confirmSubscriptionSnapshot(
      config,
      c.subscriptions[0].subscriptionId,
      'snapshot',
      now,
    ).ok,
  ).toBe(true);
  expect(config.SourcePool).toEqual([]);
});
test('T07 successful playback clears verification reservation', () => {
  const s = {
    ...site('x'),
    from: 'custom',
    verificationStartedAt: new Date(now).toISOString(),
  };
  recordPlaybackEvidence(
    s,
    { valid: true, playbackStatus: 'passed' },
    new Date(now).toISOString(),
  );
  expect(s.verificationStartedAt).toBeUndefined();
});
test('migration is idempotent through JSON and rename preserves subscription identity', () => {
  const c = cfg();
  const next = normalizeSourcePoolConfig(JSON.parse(JSON.stringify(c)));
  expect(next).toEqual(c);
  next.subscriptions[0].name = 'renamed';
  expect(normalizeSourcePoolConfig(next).subscriptions[0].subscriptionId).toBe(
    c.subscriptions[0].subscriptionId,
  );
});

test('T03 cooling recovery respects capacity and never revives missing ordinary listings', async () => {
  const c = cfg();
  const lists = [
    Array.from({ length: 200 }, (_, i) => site(`active${i}`)),
    [site('missing')],
  ];
  const r = reconcileSources([], [], c, fetches(c, lists), now);
  const missing = r.pool.find((s) => s.key === 'missing');
  c.subscriptions[1].lastListing = [];
  c.subscriptions.forEach((s) => {
    s.lastAttemptAt = new Date(now).toISOString();
    s.nextRetryAt = '2027-01-01';
  });
  const demoted = {
    ...missing,
    key: 'demoted',
    api: 'https://demoted.example.com/api',
    origin: 'demoted',
    demoted: true,
  };
  c.evictions = {
    [normalizeApiUrl(missing.api)]: {
      count: 1,
      retryAt: new Date(now).toISOString(),
      candidate: missing,
    },
    [normalizeApiUrl(demoted.api)]: {
      count: 1,
      retryAt: new Date(now).toISOString(),
      candidate: demoted,
    },
  };
  const config = {
    SourceConfig: [],
    SourcePool: r.pool.filter((s) => s.key !== 'missing'),
    SourcePoolConfig: c,
  };
  const result = await runSourcePool(config, {
    now: new Date(now),
    probeFn: async (s) => ({ key: s.key, valid: true, skipped: true }),
  });
  expect(result.config.SourcePool).toHaveLength(200);
  expect(result.config.SourcePool.some((s) => s.key === 'missing')).toBe(false);
  expect(result.config.SourcePool.some((s) => s.demoted)).toBe(true);
  expect(result.config.SourcePoolConfig.waiting).toHaveLength(1);
});
test.each([false, true])(
  'T07 heartbeat enabled=%s and globally stale evidence pauses automatic fill',
  async (enabled) => {
    const c = cfg();
    c.subscriptions.forEach((s) => {
      s.lastAttemptAt = new Date(now).toISOString();
      s.nextRetryAt = '2027-01-01';
    });
    const formal = {
      ...site('formal'),
      from: 'custom',
      lastHeartbeatStatus: 'valid',
      playbackStatus: 'passed',
      lastPlaybackAt: '2020-01-01',
    };
    const candidate = {
      ...site('candidate'),
      from: 'custom',
      origin: 'A',
      lastHeartbeatStatus: 'valid',
      playbackStatus: 'passed',
      lastPlaybackAt: new Date(now).toISOString(),
      consecutiveValid: 3,
    };
    const result = await runSourcePool(
      {
        SourceConfig: [formal],
        SourcePool: [candidate],
        SourcePoolConfig: c,
        SourceHeartbeatConfig: { enabled },
      },
      {
        now: new Date(now),
        probeFn: async (s) => ({ key: s.key, valid: true, skipped: true }),
      },
    );
    expect(result.summary.promoted).toEqual([]);
    expect(result.config.SourceConfig).toHaveLength(1);
    expect(
      result.config.SourcePoolConfig.decisionHistory[0].decisions.some((d) =>
        d.reason.includes('revalidation_required'),
      ),
    ).toBe(true);
  },
);
test('T07 new stale period starts once after a successful verification cycle', async () => {
  const c = cfg();
  c.subscriptions = [];
  let config = {
    SourceConfig: [
      {
        ...site('x'),
        from: 'custom',
        lastPlaybackAt: new Date(now).toISOString(),
        playbackStatus: 'passed',
        verificationStartedAt: '2020-01-01',
      },
    ],
    SourcePool: [],
    SourcePoolConfig: c,
  };
  config = (await runSourcePool(config, { now: new Date(now) })).config;
  expect(config.SourceConfig[0].verificationStartedAt).toBeUndefined();
  config = (await runSourcePool(config, { now: new Date(now + 7 * 3600_000) }))
    .config;
  const at = config.SourceConfig[0].verificationStartedAt;
  expect(at).toBe(new Date(now + 7 * 3600_000).toISOString());
  config = (await runSourcePool(config, { now: new Date(now + 14 * 3600_000) }))
    .config;
  expect(config.SourceConfig[0].verificationStartedAt).toBe(at);
});
test('T10 decision history is bounded and observation never modifies membership', async () => {
  let config = {
    SourceConfig: [],
    SourcePool: [],
    SourcePoolConfig: { ...cfg([]), observationOnly: true },
  };
  for (let i = 0; i < 35; i++)
    config = (await runSourcePool(config, { now: new Date(now + i * 1000) }))
      .config;
  expect(config.SourcePoolConfig.decisionHistory).toHaveLength(30);
  expect(config.SourceConfig).toEqual([]);
});
test('T04 manual split and merge conflict groups persist across sync', () => {
  const c = cfg();
  let r = reconcileSources(
    [],
    [],
    c,
    fetches(c, [[site('x')], [site('x', 'https://alternate.example.com/api')]]),
    now,
  );
  const group = r.pool[0].conflictGroups[0];
  const config = { SourceConfig: [], SourcePool: r.pool, SourcePoolConfig: c };
  const key = r.pool[0].key;
  expect(managePoolRecord(config, key, 'split_conflict', now).ok).toBe(true);
  r = reconcileSources(config.SourcePool, [], c, [], now);
  expect(r.pool.find((s) => s.key === key).conflictGroups).toEqual([]);
  config.SourcePool = r.pool;
  expect(managePoolRecord(config, key, 'merge_conflict', now, group).ok).toBe(
    true,
  );
  r = reconcileSources(config.SourcePool, [], c, [], now);
  expect(r.pool.find((s) => s.key === key).conflictGroups).toEqual([group]);
});
test('T01 protocol upgrade preserves endpoint identity but resets playback evidence and increments version', () => {
  const c = cfg(['A']);
  const x = site('x', 'http://x.example.com/api');
  let r = reconcileSources([], [], c, fetches(c, [[x]]), now);
  r.pool[0].consecutiveValid = 3;
  r.pool[0].lastPlaybackAt = new Date(now).toISOString();
  const original = r.pool[0];
  r = reconcileSources(
    r.pool,
    [],
    c,
    fetches(c, [[{ ...x, api: 'https://x.example.com/api' }]]),
    now,
  );
  expect(r.pool[0].endpointId).toBe(original.endpointId);
  expect(r.pool[0].key).toBe(original.key);
  expect(r.pool[0].endpointRevision).toBe(2);
  expect(r.pool[0].lastPlaybackAt).toBeUndefined();
});

test('T13 long-term low success rate yields to new candidates within the same subscription', () => {
  const c = cfg(['A']);
  let r = reconcileSources(
    [],
    [],
    c,
    fetches(c, [[site('poor'), site('stable')]]),
    now,
  );
  let a = allocateCandidates(r.pool, c, now, 2);
  a.pool.forEach((p) => {
    p.playbackStatus = 'passed';
    p.lastHeartbeatStatus = 'valid';
    p.playbackHistory = Array.from({ length: 5 }, (_, i) => ({
      at: new Date(now).toISOString(),
      passed: p.key === 'stable' || i === 0,
    }));
  });
  r = reconcileSources(
    a.pool,
    [],
    c,
    fetches(c, [[site('poor'), site('stable'), site('new')]]),
    now + 2 * 86400_000,
  );
  a = allocateCandidates(r.pool, c, now + 2 * 86400_000, 2);
  expect(a.pool.map((s) => s.key).sort()).toEqual(['new', 'stable']);
  expect(a.waiting.map((s) => s.key)).toEqual(['poor']);
});
test('T09 same-quality same-speed ranking favors lower long-term variation', () => {
  const { rankSourcesByQuality } = require('../src/lib/source-heartbeat');
  const s = (key, speeds) => ({
    ...site(key),
    lastHeartbeatStatus: 'valid',
    lastHeartbeatSpeedMbps: 8,
    playbackHistory: speeds.map((speedMbps) => ({
      at: new Date(now).toISOString(),
      passed: true,
      speedMbps,
    })),
  });
  expect(
    rankSourcesByQuality(
      [s('variable', [1, 15]), s('steady', [8, 8])],
      now,
    ).map((x) => x.key),
  ).toEqual(['steady', 'variable']);
});
test('T03 no-source stale records are cleaned while ignored and demoted records survive', async () => {
  const c = cfg([]);
  const at = new Date(now - 91 * 86400_000).toISOString();
  const retryAt = new Date(now - 86400_000).toISOString();
  // Explicitly resolved orphan: empty sources alone could be ambiguous legacy data.
  const p = {
    ...site('expired'),
    from: 'custom',
    origin: 'gone',
    sources: [],
    legacyUnresolved: false,
  };
  const d = {
    ...site('demoted'),
    from: 'custom',
    origin: 'demoted',
    demoted: true,
  };
  c.evictions = {
    [normalizeApiUrl(p.api)]: { at, retryAt, count: 1, candidate: p },
    [normalizeApiUrl(d.api)]: { at, retryAt, count: 1, candidate: d },
    'ignored.example.com': { at, retryAt, count: 1, ignored: true },
  };
  const result = await runSourcePool(
    { SourceConfig: [], SourcePool: [], SourcePoolConfig: c },
    { now: new Date(now), syncOnly: true },
  );
  expect(
    result.config.SourcePoolConfig.evictions[normalizeApiUrl(p.api)],
  ).toBeUndefined();
  expect(
    result.config.SourcePoolConfig.evictions[normalizeApiUrl(d.api)],
  ).toBeDefined();
  expect(
    result.config.SourcePoolConfig.evictions['ignored.example.com'],
  ).toBeDefined();
});

test('T01 preferred raw address change revalidates even while another source retains HTTP', () => {
  const c = cfg();
  const x = site('x', 'http://x.example.com/api');
  let r = reconcileSources([], [], c, fetches(c, [[x], [x]]), now);
  r.pool[0].playbackStatus = 'passed';
  r.pool[0].lastPlaybackAt = new Date(now).toISOString();
  r = reconcileSources(
    r.pool,
    [],
    c,
    fetches(c, [[{ ...x, api: 'https://x.example.com/api' }], [x]]),
    now,
  );
  expect(r.pool).toHaveLength(1);
  expect(r.pool[0].sources).toHaveLength(2);
  expect(r.pool[0].api).toBe('https://x.example.com/api');
  expect(r.pool[0].lastPlaybackAt).toBeUndefined();
  expect(r.pool[0].endpointRevision).toBe(2);
});

test('T04 source priority fallback changes request URL and revalidates on deletion', () => {
  const c = cfg();
  const x = site('x', 'https://x.example.com/api'),
    y = site('x', 'http://x.example.com/api');
  let r = reconcileSources([], [], c, fetches(c, [[x], [y]]), now);
  r.pool[0].playbackStatus = 'passed';
  r.pool[0].lastPlaybackAt = new Date(now).toISOString();
  c.subscriptions.shift();
  r = reconcileSources(r.pool, [], c, [], now);
  expect(r.pool).toHaveLength(1);
  expect(r.pool[0].api).toBe(y.api);
  expect(r.pool[0].playbackStatus).toBe('unverified');
  expect(r.pool[0].sources).toHaveLength(1);
});

test('T05 four skipped rounds cover every candidate twice without changing success or failure counts', async () => {
  const c = cfg(['A']);
  c.subscriptions[0].lastAttemptAt = new Date(now).toISOString();
  c.subscriptions[0].nextRetryAt = '2027-01-01';
  const candidates = Array.from({ length: 100 }, (_, i) => ({
    ...site(`skip${i}`),
    from: 'custom',
    origin: 'A',
    consecutiveValid: 1,
    heartbeatFailCount: 2,
  }));
  let config = {
    SourceConfig: [],
    SourcePool: candidates,
    SourcePoolConfig: c,
  };
  const attempts = {};
  const probeFn = async (s) => {
    attempts[s.key] = (attempts[s.key] || 0) + 1;
    return { key: s.key, valid: true, skipped: true };
  };
  for (let i = 0; i < 4; i++)
    config = (
      await runSourcePool(config, {
        now: new Date(now + i * 6 * 60_000),
        probeFn,
      })
    ).config;
  expect(Object.keys(attempts)).toHaveLength(100);
  expect(Math.min(...Object.values(attempts))).toBeGreaterThanOrEqual(2);
  expect(
    config.SourcePool.every(
      (s) => s.consecutiveValid === 1 && s.heartbeatFailCount === 2,
    ),
  ).toBe(true);
});
test('T02 100 to 20 response creates a version-bound pending snapshot without clearing candidates', async () => {
  const c = cfg(['A']);
  const sites = Array.from({ length: 100 }, (_, i) => site(`source${i}`));
  c.subscriptions[0].lastValidCount = 100;
  c.subscriptions[0].lastListing = sites;
  const r = reconcileSources([], [], c, fetches(c, [sites]), now);
  const result = await runSourcePool(
    { SourceConfig: [], SourcePool: r.pool, SourcePoolConfig: c },
    {
      now: new Date(now),
      syncOnly: true,
      forceSync: true,
      fetchFn: async () => ({
        ok: true,
        text: async () =>
          JSON.stringify({
            api_site: Object.fromEntries(
              sites.slice(0, 20).map((s) => [s.key, s]),
            ),
          }),
      }),
    },
  );
  expect(result.config.SourcePool).toHaveLength(100);
  const sub = result.config.SourcePoolConfig.subscriptions[0];
  expect(sub.lastSuccessAt).toBeUndefined();
  expect(sub.pendingSnapshot.sites).toHaveLength(20);
  expect(
    confirmSubscriptionSnapshot(
      result.config,
      sub.subscriptionId,
      sub.pendingSnapshot.id,
      now,
    ).ok,
  ).toBe(true);
  expect(result.config.SourcePool).toHaveLength(20);
});

test('T11 six subscriptions retry only the failed subscription after its independent backoff', async () => {
  const c = cfg(['A', 'B', 'C', 'D', 'E', 'F']);
  const firstFetch = jest.fn(async (url) =>
    url === c.subscriptions[0].url
      ? { ok: false, status: 503 }
      : {
          ok: true,
          text: async () =>
            JSON.stringify({
              api_site: { x: site(`x${url.split('//')[1].split('.')[0]}`) },
            }),
        },
  );
  let result = await runSourcePool(
    { SourceConfig: [], SourcePool: [], SourcePoolConfig: c },
    {
      now: new Date(now),
      syncOnly: true,
      forceSync: true,
      fetchFn: firstFetch,
    },
  );
  expect(firstFetch).toHaveBeenCalledTimes(6);
  const retry = jest.fn(async () => ({
    ok: true,
    text: async () =>
      JSON.stringify({ api_site: { recovered: site('recovered') } }),
  }));
  result = await runSourcePool(result.config, {
    now: new Date(now + 15 * 60_000),
    syncOnly: true,
    fetchFn: retry,
  });
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry.mock.calls[0][0]).toBe(c.subscriptions[0].url);
  expect(result.config.SourcePoolConfig.subscriptions[0].failureCount).toBe(0);
});
test('T10 same input and clock produce identical observation decisions', async () => {
  const c = cfg(['A']);
  c.observationOnly = true;
  c.subscriptions[0].lastAttemptAt = new Date(now).toISOString();
  c.subscriptions[0].nextRetryAt = '2027-01-01';
  const candidate = {
    ...site('candidate'),
    from: 'custom',
    origin: 'A',
    consecutiveValid: 2,
    playbackStatus: 'passed',
    lastPlaybackAt: new Date(now).toISOString(),
    lastHeartbeatStatus: 'valid',
  };
  const initial = {
    SourceConfig: [],
    SourcePool: [candidate],
    SourcePoolConfig: c,
  };
  const options = {
    now: new Date(now),
    probeFn: async (s) => ({ key: s.key, valid: true, skipped: true }),
  };
  const a = await runSourcePool(JSON.parse(JSON.stringify(initial)), options),
    b = await runSourcePool(JSON.parse(JSON.stringify(initial)), options);
  expect(a.config.SourcePoolConfig.decisionHistory[0].decisions).toEqual(
    b.config.SourcePoolConfig.decisionHistory[0].decisions,
  );
  expect(a.summary.suggestedPromoted).toEqual(b.summary.suggestedPromoted);
  expect(a.config.SourceConfig).toEqual([]);
});

test('T03 legacy ignored record without request metadata can be unignored without guessing an API', () => {
  const config = {
    SourceConfig: [],
    SourcePool: [],
    SourcePoolConfig: {
      ...cfg([]),
      evictions: {
        'legacy.example.com/api': {
          ignored: true,
          count: 1,
          retryAt: new Date(now).toISOString(),
        },
      },
    },
  };
  expect(
    managePoolRecord(config, 'legacy.example.com/api', 'unignore', now).ok,
  ).toBe(true);
  expect(
    config.SourcePoolConfig.evictions['legacy.example.com/api'].ignored,
  ).toBe(false);
  expect(config.SourcePool).toEqual([]);
});
