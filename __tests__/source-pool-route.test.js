/** @jest-environment node */
jest.mock('../src/lib/config', () => ({ getConfig: jest.fn() }));
jest.mock('../src/lib/admin-config-mutation', () => ({
  persistAdminConfigMutation: jest.fn(async (c) => c),
}));
jest.mock('../src/lib/auth', () => ({
  getAuthSecret: jest.fn(),
  verifyApiAuth: () => ({
    isValid: true,
    isLocalMode: false,
    username: 'pool-test-admin',
  }),
}));
const { POST } = require('../src/app/api/admin/source/pool/route');
const { getConfig } = require('../src/lib/config');
const {
  persistAdminConfigMutation,
} = require('../src/lib/admin-config-mutation');
const { normalizeSourcePoolConfig } = require('../src/lib/source-heartbeat');
const { reconcileSources } = require('../src/lib/source-pool-model');
const request = (body) => ({ json: async () => body });
beforeEach(() => jest.clearAllMocks());
function fixture() {
  const cfg = normalizeSourcePoolConfig({
    subscriptions: [
      { name: 'A', url: 'https://a.example.com/sub', enabled: true },
      { name: 'B', url: 'https://b.example.com/sub', enabled: true },
    ],
  });
  const sites = [{ key: 'x', name: 'X', api: 'https://x.example.com/api' }];
  const r = reconcileSources(
    [],
    [],
    cfg,
    cfg.subscriptions.map((s) => ({ subscriptionId: s.subscriptionId, sites })),
    Date.now(),
  );
  return {
    UserConfig: { Users: [{ username: 'pool-test-admin', role: 'admin' }] },
    SourceConfig: [],
    SourcePool: r.pool,
    SourcePoolConfig: cfg,
  };
}
test('T04 saving renamed subscription preserves identity and runtime state', async () => {
  const c = fixture();
  c.SourcePool[0].consecutiveValid = 3;
  c.SourcePoolConfig.subscriptions[0].failureCount = 2;
  getConfig.mockResolvedValue(c);
  const subs = c.SourcePoolConfig.subscriptions.map((s, i) => ({
    ...s,
    name: i === 0 ? 'Renamed' : s.name,
    failureCount: 999,
  }));
  const res = await POST(
    request({
      action: 'update_config',
      config: { subscriptions: subs, observationOnly: true },
    }),
  );
  expect(res.status).toBe(200);
  const saved = persistAdminConfigMutation.mock.calls[0][0];
  expect(saved.SourcePool[0].sources).toHaveLength(2);
  expect(saved.SourcePool[0].consecutiveValid).toBe(3);
  expect(saved.SourcePoolConfig.subscriptions[0].failureCount).toBe(2);
  expect(saved.SourcePoolConfig.observationOnly).toBe(true);
});
test('T04 deleting only one subscription preserves shared endpoint', async () => {
  const c = fixture();
  getConfig.mockResolvedValue(c);
  const res = await POST(
    request({
      action: 'update_config',
      config: { subscriptions: [c.SourcePoolConfig.subscriptions[1]] },
    }),
  );
  expect(res.status).toBe(200);
  expect(c.SourcePool).toHaveLength(1);
  expect(c.SourcePool[0].sources).toHaveLength(1);
});
test('T12 URL edit increments revision and clears obsolete snapshot', async () => {
  const c = fixture();
  c.SourcePoolConfig.subscriptions[0].pendingSnapshot = {
    id: 'old',
    at: '2026-01-01',
    sites: [],
  };
  getConfig.mockResolvedValue(c);
  const subs = c.SourcePoolConfig.subscriptions.map((s, i) =>
    i === 0 ? { ...s, url: 'https://new.example.com/sub' } : s,
  );
  expect(
    (
      await POST(
        request({ action: 'update_config', config: { subscriptions: subs } }),
      )
    ).status,
  ).toBe(200);
  expect(c.SourcePoolConfig.subscriptions[0].revision).toBe(2);
  expect(c.SourcePoolConfig.subscriptions[0].pendingSnapshot).toBeUndefined();
});
test('T02 stale snapshot confirmation is rejected without saving', async () => {
  const c = fixture();
  getConfig.mockResolvedValue(c);
  expect(
    (
      await POST(
        request({
          action: 'confirm_snapshot',
          subscriptionId: c.SourcePoolConfig.subscriptions[0].subscriptionId,
          snapshotId: 'stale',
        }),
      )
    ).status,
  ).toBe(409);
  expect(persistAdminConfigMutation).not.toHaveBeenCalled();
});
test('T11 retry requires an explicit subscription identity', async () => {
  getConfig.mockResolvedValue(fixture());
  expect((await POST(request({ action: 'retry_subscription' }))).status).toBe(
    400,
  );
});

test('P0-1 repeated admin saves and JSON restarts preserve unresolved old candidates', async () => {
  let c = fixture();
  c.SourcePool = ['unknown', 'duplicate', 'old-name'].map((origin, i) => ({
    key: `legacy${i}`,
    name: `Legacy ${i}`,
    api: `https://legacy${i}.example.com/api`,
    from: 'custom',
    origin,
    playbackHistory: [{ at: '2026-01-01', passed: true }],
  }));
  c.SourcePoolConfig.subscriptions.forEach((s) => {
    s.name = 'duplicate';
  });
  for (let i = 0; i < 5; i++) {
    c = JSON.parse(JSON.stringify(c));
    getConfig.mockResolvedValue(c);
    const res = await POST(
      request({
        action: 'update_config',
        config: {
          subscriptions: c.SourcePoolConfig.subscriptions.map((s) => ({
            ...s,
            enabled: false,
          })),
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(c.SourcePool).toHaveLength(3);
    expect(
      c.SourcePool.every(
        (s) => s.legacyUnresolved && s.playbackHistory.length === 1,
      ),
    ).toBe(true);
  }
});

test('P0-1 resolving legacy origin requires a successful snapshot and is persisted by admin route', async () => {
  const c = fixture();
  const candidate = c.SourcePool[0];
  candidate.legacyUnresolved = true;
  candidate.sources = [];
  getConfig.mockResolvedValue(c);
  const body = {
    action: 'resolve_legacy',
    key: candidate.key,
    subscriptionId: c.SourcePoolConfig.subscriptions[0].subscriptionId,
  };
  expect((await POST(request(body))).status).toBe(409);
  expect(persistAdminConfigMutation).not.toHaveBeenCalled();
  c.SourcePoolConfig.subscriptions[0].lastListing = [
    { key: 'x', name: 'X', api: candidate.api },
  ];
  expect((await POST(request(body))).status).toBe(200);
  expect(persistAdminConfigMutation).toHaveBeenCalledTimes(1);
  expect(c.SourcePool[0].legacyUnresolved).toBe(false);
  expect(c.SourcePool[0].sources).toHaveLength(1);
});

test('P1-2 admin disabling and reenabling subscriptions reallocates capacity across JSON saves', async () => {
  let c = fixture();
  const subs = c.SourcePoolConfig.subscriptions;
  const r = reconcileSources(
    [],
    [],
    c.SourcePoolConfig,
    subs.map((s, j) => ({
      subscriptionId: s.subscriptionId,
      sites: Array.from({ length: 200 }, (_, i) => ({
        key: `${j}s${i}`,
        name: `${j}s${i}`,
        api: `https://sub${j}s${i}.example.com/api`,
      })),
    })),
    Date.now(),
  );
  const { allocateCandidates } = require('../src/lib/source-pool-model');
  const a = allocateCandidates(r.pool, c.SourcePoolConfig, Date.now());
  c.SourcePool = a.pool;
  c.SourcePoolConfig.waiting = a.waiting;
  for (const enabled of [false, false, false, true]) {
    c = JSON.parse(JSON.stringify(c));
    getConfig.mockResolvedValue(c);
    const res = await POST(
      request({
        action: 'update_config',
        config: {
          subscriptions: c.SourcePoolConfig.subscriptions.map((s, i) =>
            i === 0 ? { ...s, enabled } : s,
          ),
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(c.SourcePool).toHaveLength(200);
    expect(c.SourcePool.filter((s) => s.origin === 'A')).toHaveLength(
      enabled ? 100 : 0,
    );
    expect(c.SourcePool.filter((s) => s.origin === 'B')).toHaveLength(
      enabled ? 100 : 200,
    );
    expect([...c.SourcePool, ...c.SourcePoolConfig.waiting]).toHaveLength(400);
  }
});
