/** @jest-environment node */
const { runSourcePool } = require('../src/lib/source-pool');
const { runSourceHeartbeat } = require('../src/lib/source-heartbeat');
const { enqueueSourceTask } = require('../src/lib/source-task-queue');
test('T12 pool and heartbeat queue distinct semantics and commit each task before next read', async () => {
  const events = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const config = {
    SourceConfig: [
      { key: 'a', name: 'A', api: 'https://a.example.com/api', from: 'custom' },
    ],
    SourcePool: [],
    SourcePoolConfig: { enabled: true, subscriptions: [] },
  };
  let reads = 0;
  const getLatestConfig = async () => {
    events.push(`read${++reads}`);
    return JSON.parse(JSON.stringify(config));
  };
  const sync = runSourcePool(config, {
    syncOnly: true,
    getLatestConfig,
    persistConfig: async () => {
      events.push('sync_commit');
      await gate;
    },
  });
  const heartbeat = runSourceHeartbeat(config, {
    getLatestConfig,
    probeFn: async (s) => {
      events.push('heartbeat_probe');
      return { key: s.key, valid: true, playbackStatus: 'passed' };
    },
    persistConfig: async () => events.push('heartbeat_commit'),
  });
  const peak = runSourcePool(config, {
    peak: true,
    getLatestConfig,
    persistConfig: async () => events.push('peak_commit'),
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(events).toContain('sync_commit');
  expect(events).not.toContain('heartbeat_probe');
  release();
  await Promise.all([sync, heartbeat, peak]);
  expect(events.indexOf('sync_commit')).toBeLessThan(
    events.indexOf('heartbeat_probe'),
  );
  expect(events.indexOf('heartbeat_commit')).toBeLessThan(
    events.indexOf('peak_commit'),
  );
  expect(reads).toBe(6);
});
test('T12 rejected background task releases shared queue', async () => {
  await expect(
    enqueueSourceTask(async () => {
      throw Error('failed');
    }),
  ).rejects.toThrow('failed');
  await expect(enqueueSourceTask(async () => 42)).resolves.toBe(42);
});

test('T11 scheduled pool task rechecks due time after waiting and does not repeat commit', async () => {
  const now = new Date('2026-01-01T00:00:00Z');
  let config = {
    SourceConfig: [],
    SourcePool: [],
    SourcePoolConfig: { enabled: true, subscriptions: [] },
  };
  const persistConfig = jest.fn(async (c) => {
    config = c;
  });
  const getLatestConfig = async () => config;
  await runSourcePool(config, { now, getLatestConfig, persistConfig });
  await runSourcePool(config, {
    now,
    getLatestConfig,
    persistConfig,
    scheduled: true,
  });
  expect(persistConfig).toHaveBeenCalledTimes(1);
});

test('T12 scheduled heartbeat rechecks due state when dequeued', async () => {
  const now = new Date('2026-01-01T00:00:00Z');
  let config = {
    SourceConfig: [
      { key: 'a', name: 'A', api: 'https://a.example.com/api', from: 'custom' },
    ],
    SourceHeartbeatConfig: { enabled: true, intervalMinutes: 60 },
  };
  const persistConfig = jest.fn(async (c) => {
    config = c;
  });
  const options = {
    now,
    getLatestConfig: async () => config,
    persistConfig,
    scheduled: true,
    probeFn: jest.fn(async (s) => ({
      key: s.key,
      valid: true,
      playbackStatus: 'passed',
    })),
  };
  await runSourceHeartbeat(config, options);
  await runSourceHeartbeat(config, options);
  expect(persistConfig).toHaveBeenCalledTimes(1);
  expect(options.probeFn).toHaveBeenCalledTimes(1);
});
