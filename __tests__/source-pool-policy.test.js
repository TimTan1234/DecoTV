/** @jest-environment node */
const {
  recentEvidence,
  SOURCE_POOL_POLICY,
} = require('../src/lib/source-pool-policy');
const {
  isUsableCandidate,
  fillFromPool,
  swapWithPool,
} = require('../src/lib/source-pool');
const {
  countActiveValidSources,
  recordPlaybackEvidence,
  normalizeSourcePoolConfig,
} = require('../src/lib/source-heartbeat');
const now = Date.parse('2026-01-01T12:00:00Z');
const source = (extra = {}) => ({
  key: 'a',
  name: 'A',
  api: 'https://a.example.com/api',
  from: 'custom',
  lastHeartbeatStatus: 'valid',
  playbackStatus: 'passed',
  lastPlaybackAt: new Date(now).toISOString(),
  consecutiveValid: 2,
  ...extra,
});
test('T06 evidence boundaries, future timestamps and missing evidence', () => {
  expect(
    recentEvidence(
      new Date(now - SOURCE_POOL_POLICY.evidenceMs).toISOString(),
      now,
    ),
  ).toBe(true);
  for (const at of [
    undefined,
    '2020-01-01',
    new Date(now + 1).toISOString(),
    new Date(now - SOURCE_POOL_POLICY.evidenceMs - 1).toISOString(),
  ]) {
    expect(isUsableCandidate(source({ lastPlaybackAt: at }), now)).toBe(false);
  }
});
test('T07 unknown formal sources reserve slots and enabled does not imply playable', () => {
  const unknown = source({
    playbackStatus: undefined,
    lastPlaybackAt: undefined,
  });
  expect(countActiveValidSources([unknown], now)).toBe(0);
  expect(
    fillFromPool(
      [unknown],
      [source({ key: 'b', api: 'https://b.example.com' })],
      20,
      now,
    ).promoted,
  ).toHaveLength(1);
});
test('T08 API success alone never provides playback evidence', () => {
  const s = source();
  recordPlaybackEvidence(s, { valid: true }, new Date(now).toISOString());
  expect(s.playbackStatus).toBe('unverified');
  expect(isUsableCandidate(s, now)).toBe(false);
  expect(s.playbackHistory).toBeUndefined();
});
test('T09 unstable fast candidate cannot replace a stable formal source', () => {
  const history = (passed) =>
    Array.from({ length: 30 }, (_, i) => ({
      at: new Date(now).toISOString(),
      passed: i < passed,
    }));
  const formal = source({
    lastHeartbeatSpeedMbps: 8,
    playbackHistory: history(30),
  });
  const candidate = source({
    key: 'b',
    api: 'https://b.example.com',
    origin: 'sub',
    lastHeartbeatSpeedMbps: 15,
    playbackHistory: history(18),
  });
  expect(
    swapWithPool([formal], [candidate], new Set(), now).swapped,
  ).toHaveLength(0);
});
test('T03 eviction state survives normalization and JSON restart', () => {
  const evictions = {
    'a.example.com/api': {
      count: 2,
      retryAt: new Date(now).toISOString(),
      ignored: true,
    },
  };
  const normalized = normalizeSourcePoolConfig(
    JSON.parse(JSON.stringify({ evictions, observationOnly: true })),
  );
  expect(normalized.evictions).toEqual(evictions);
  expect(normalized.observationOnly).toBe(true);
});
test('bounded playback history excludes skipped and unverified samples', () => {
  const s = source();
  for (let i = 0; i < 100; i++)
    recordPlaybackEvidence(
      s,
      { valid: true, playbackStatus: 'passed' },
      new Date(now).toISOString(),
    );
  recordPlaybackEvidence(
    s,
    { valid: true, skipped: true },
    new Date(now).toISOString(),
  );
  expect(s.playbackHistory).toHaveLength(30);
});

test('T07 full formal list with failures can replenish, preserving all manual sources', () => {
  const formal = Array.from({ length: 20 }, (_, i) =>
    source({
      key: `f${i}`,
      api: `https://f${i}.example.com`,
      lastHeartbeatStatus: i < 8 ? 'invalid' : 'valid',
      playbackStatus: i < 8 ? 'failed' : 'passed',
    }),
  );
  const pool = Array.from({ length: 50 }, (_, i) =>
    source({ key: `c${i}`, origin: 'sub', api: `https://c${i}.example.com` }),
  );
  const result = fillFromPool(formal, pool, 20, now);
  expect(result.promoted).toHaveLength(2);
  expect(result.formal.slice(0, 20)).toEqual(formal);
});
test('T07 expired pending reservation no longer blocks replenishment', () => {
  const unknown = source({
    playbackStatus: 'unverified',
    lastPlaybackAt: undefined,
    verificationStartedAt: new Date(
      now - SOURCE_POOL_POLICY.evidenceMs,
    ).toISOString(),
  });
  expect(
    fillFromPool(
      [unknown],
      [source({ key: 'b', api: 'https://b.example.com' })],
      1,
      now,
    ).promoted,
  ).toHaveLength(1);
});
test('T03 cooling and ignored endpoints are excluded before target selection', () => {
  const {
    pickProbeTargets,
    normalizeApiUrl,
  } = require('../src/lib/source-pool');
  const c = source();
  for (const record of [
    { ignored: true, retryAt: new Date(now - 1).toISOString() },
    { retryAt: new Date(now + 1).toISOString() },
  ]) {
    expect(
      pickProbeTargets([c], 60, now, { [normalizeApiUrl(c.api)]: record }),
    ).toEqual([]);
  }
});

test('T07 repeated failures cannot grow formal pool without bound or remove protected entries', () => {
  const protectedSources = Array.from({ length: 20 }, (_, i) =>
    source({
      key: `m${i}`,
      api: `https://m${i}.example.com`,
      lastHeartbeatStatus: 'invalid',
      playbackStatus: 'failed',
      pinned: i === 0,
      from: i === 1 ? 'config' : 'custom',
    }),
  );
  let formal = protectedSources;
  let pool = Array.from({ length: 50 }, (_, i) =>
    source({ key: `c${i}`, origin: 'sub', api: `https://c${i}.example.com` }),
  );
  for (let i = 0; i < 30; i++) {
    const result = fillFromPool(formal, pool, 20, now);
    formal = result.formal.map((s) =>
      s.addedByPool
        ? { ...s, lastHeartbeatStatus: 'invalid', playbackStatus: 'failed' }
        : s,
    );
    pool = result.pool;
    expect(formal.length).toBeLessThanOrEqual(40);
    expect(formal.filter((s) => !s.addedByPool)).toEqual(protectedSources);
  }
});

test('T04 one conflict group receives at most one automatic fill slot per round', () => {
  const a = source({ origin: 'sub', conflictGroups: ['group'] }),
    b = source({
      key: 'b',
      api: 'https://b.example.com',
      origin: 'sub',
      conflictGroups: ['group'],
    });
  expect(fillFromPool([], [a, b], 20, now).promoted).toHaveLength(1);
});
test('T04 verified alternate can replace failed automatic group member but preserves manual member', () => {
  const failed = source({
    addedByPool: true,
    playbackStatus: 'failed',
    lastHeartbeatStatus: 'invalid',
    conflictGroups: ['group'],
  });
  const b = source({
    key: 'b',
    api: 'https://b.example.com',
    origin: 'sub',
    conflictGroups: ['group'],
  });
  const r = fillFromPool([failed], [b], 1, now);
  expect(r.promoted).toHaveLength(1);
  expect(r.formal.map((s) => s.key)).toEqual(['b']);
  expect(r.pool[0].demoted).toBe(true);
  expect(
    fillFromPool([{ ...failed, addedByPool: false }], [b], 1, now).promoted,
  ).toHaveLength(0);
});
test('T04 quality swap may replace its own group member while keeping one formal member', () => {
  const history = Array.from({ length: 5 }, () => ({
    at: new Date(now).toISOString(),
    passed: true,
    speedMbps: 5,
  }));
  const a = source({
    lastHeartbeatSpeedMbps: 5,
    playbackHistory: history,
    conflictGroups: ['g'],
  });
  const b = source({
    key: 'b',
    api: 'https://b.example.com',
    origin: 'sub',
    lastHeartbeatSpeedMbps: 10,
    playbackHistory: history,
    conflictGroups: ['g'],
  });
  const r = swapWithPool([a], [b], new Set(), now);
  expect(r.swapped).toHaveLength(1);
  expect(r.formal).toHaveLength(1);
  expect(r.formal[0].key).toBe('b');
});
