/** @jest-environment node */
jest.mock('../src/lib/url-guard', () => ({
  ...jest.requireActual('../src/lib/url-guard'),
  guardedFetch: jest.fn(),
}));
const { guardedFetch } = require('../src/lib/url-guard');
const { probeM3u8Throughput } = require('../src/lib/source-heartbeat');
const { runSourcePool, normalizeApiUrl } = require('../src/lib/source-pool');
const now = new Date('2026-01-01T12:00:00Z');
const candidate = {
  key: 'a',
  name: 'A',
  api: 'https://a.example.com/api',
  from: 'custom',
  origin: 'sub',
  playbackStatus: 'passed',
  lastPlaybackAt: now.toISOString(),
  lastHeartbeatStatus: 'valid',
  consecutiveValid: 2,
};
const config = () => ({
  SourceConfig: [],
  SourcePool: [{ ...candidate }],
  SourcePoolConfig: {
    enabled: true,
    subscriptions: [
      {
        name: 'sub',
        url: 'https://sub.example.com/config',
        enabled: true,
        lastAttemptAt: now.toISOString(),
        nextRetryAt: '2027-01-01',
      },
    ],
    targetActive: 20,
    syncIntervalHours: 24,
  },
});
test.each([true, false])(
  'empty media never passes, stream=%s',
  async (stream) => {
    guardedFetch.mockReset();
    guardedFetch.mockResolvedValueOnce({
      ok: true,
      text: async () => '#EXTM3U\n#EXTINF:10\nseg.ts',
    });
    guardedFetch.mockResolvedValueOnce({
      ok: true,
      body: stream
        ? {
            getReader: () => ({
              read: async () => ({ done: true }),
              cancel: async () => {},
            }),
          }
        : null,
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    expect(
      (await probeM3u8Throughput('https://media.example.com/index.m3u8', 100))
        .ok,
    ).toBe(false);
  },
);
test('cooling endpoint never invokes network probe', async () => {
  const c = config();
  c.SourcePoolConfig.evictions = {
    [normalizeApiUrl(candidate.api)]: { count: 1, retryAt: '2027-01-01' },
  };
  const probeFn = jest.fn();
  await runSourcePool(c, { now, probeFn });
  expect(probeFn).not.toHaveBeenCalled();
});
test.each(['disabled', 'deleted'])(
  'subscription %s during probe discards evidence and promotion',
  async (state) => {
    const initial = config(),
      latest = config();
    if (state === 'deleted') latest.SourcePoolConfig.subscriptions = [];
    else latest.SourcePoolConfig.subscriptions[0].enabled = false;
    let reads = 0;
    const result = await runSourcePool(initial, {
      now,
      getLatestConfig: async () => (++reads === 1 ? initial : latest),
      probeFn: async () => ({
        key: 'a',
        valid: true,
        status: 'valid',
        playbackStatus: 'passed',
      }),
    });
    expect(result.summary.promoted).toEqual([]);
    // Disabled-only entries now release capacity into the persisted paused queue.
    const retained = [
      ...result.config.SourcePool,
      ...(result.config.SourcePoolConfig.waiting || []),
    ];
    expect(retained).toHaveLength(1);
    expect(retained[0].lastHeartbeatAt).toBeUndefined();
    if (state === 'disabled') {
      expect(result.config.SourcePool).toHaveLength(0);
      expect(retained[0].capacityState).toBe('paused');
    }
  },
);
test('observation computes suggestions while preserving members and quality metadata', async () => {
  const c = config();
  c.SourcePoolConfig.observationOnly = true;
  const result = await runSourcePool(c, {
    now,
    probeFn: async () => ({
      key: 'a',
      valid: true,
      status: 'valid',
      playbackStatus: 'passed',
    }),
  });
  expect(result.summary.suggestedPromoted).toHaveLength(1);
  expect(result.summary.promoted).toEqual([]);
  expect(result.config.SourceConfig).toEqual([]);
  expect(result.config.SourcePool).toHaveLength(1);
});

test('T12 same-address endpoint version change discards in-flight candidate result', async () => {
  const initial = config(),
    latest = config();
  initial.SourcePool[0].endpointRevision = 1;
  latest.SourcePool[0].endpointRevision = 2;
  latest.SourcePool[0].playbackStatus = 'unverified';
  latest.SourcePool[0].lastPlaybackAt = undefined;
  let reads = 0;
  const result = await runSourcePool(initial, {
    now,
    getLatestConfig: async () => (++reads === 1 ? initial : latest),
    probeFn: async () => ({
      key: 'a',
      valid: true,
      status: 'valid',
      playbackStatus: 'passed',
    }),
  });
  expect(result.summary.discarded).toBe(1);
  expect(result.config.SourcePool[0].lastHeartbeatAt).toBeUndefined();
  expect(result.summary.promoted).toEqual([]);
});
