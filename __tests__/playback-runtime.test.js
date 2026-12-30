/* global it, test, expect, jest */
const { PlaybackRuntime } = require('../src/lib/playback-runtime');

it('三人同一时间测速只下载一次，手动刷新绕过缓存，私有请求隔离', async () => {
  const runtime = new PlaybackRuntime();
  const run = jest.fn(async () => ({ status: 'ok' }));
  const request = (key, refresh = false) =>
    runtime.probe(key, true, 5000, run, refresh);
  await Promise.all([request('a'), request('a'), request('a')]);
  await request('a');
  expect(run).toHaveBeenCalledTimes(1);
  expect(runtime.snapshot()).toMatchObject({ running: 0, hits: 1, merged: 2 });
  await request('a', true);
  await Promise.all([request(''), request('')]);
  expect(run).toHaveBeenCalledTimes(4);
});

it('播放时只派发一个后台任务，前台复用并提升排队任务，失败释放名额', async () => {
  const runtime = new PlaybackRuntime();
  runtime.report('s', 'user', 1, true);
  const release = [];
  const run = () => new Promise((resolve) => release.push(resolve));
  const first = runtime.probe('first', false, 1000, run);
  const queued = runtime.probe('queued', false, 1000, run);
  expect(runtime.snapshot()).toMatchObject({ running: 1, queued: 1 });
  const foreground = runtime.probe('queued', true, 1000, run);
  expect(foreground).toBe(queued);
  const error = runtime.probe('err', true, 1000, async () => {
    throw Error('test');
  });
  expect(runtime.snapshot().running).toBe(3);
  await expect(error).rejects.toThrow('test');
  release.forEach((resolve) => resolve({ status: 'ok' }));
  await Promise.all([first, foreground]);
  expect(runtime.snapshot()).toMatchObject({ running: 0, queued: 0 });
});
it('汇总账号、窗口和速率，剔除过期会话和故障', () => {
  const runtime = new PlaybackRuntime();
  runtime.report('1', 'a', 2, true, 100);
  runtime.report('2', 'a', 3, true, 100);
  runtime.report('3', 'b', null, true, 100);
  expect(runtime.snapshot(200)).toMatchObject({
    users: 2,
    sessions: 3,
    mbps: 5,
    measured: 2,
  });
  runtime.report('2', 'a', null, false, 300);
  expect(runtime.snapshot(400).sessions).toBe(2);
  expect(runtime.snapshot(30100).sessions).toBe(0);
  runtime.observe('src', 480, true, 100);
  expect(runtime.hints('src', 200)).toMatchObject({
    observedHeight: 480,
    cooling: true,
  });
  runtime.observe('src', 1080, false, 300);
  expect(runtime.hints('src', 700000)).toMatchObject({
    observedHeight: 720,
    cooling: false,
  });
});

it('心跳与后台测速共用限额，播放优先，拥堵时丢弃过期任务', async () => {
  jest.useFakeTimers();
  try {
    const runtime = new PlaybackRuntime();
    let release;
    runtime.report('s', 'user', 1, true);
    const check = runtime.backgroundCheck(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const run = jest.fn(async () => ({ status: 'ok' }));
    const overdue = runtime.probe('x', false, 100, run);
    const playing = runtime.probe('y', true, 100, run);
    await playing;
    expect(run).toHaveBeenCalledTimes(1);
    const rejected = expect(overdue).rejects.toThrow('等待测速超时');
    await jest.advanceTimersByTimeAsync(101);
    await rejected;
    release(true);
    await check;
    expect(runtime.snapshot()).toMatchObject({ running: 0, queued: 0 });
  } finally {
    jest.useRealTimers();
  }
});

test('shared probe cancellation detaches a single waiter and aborts only after the last waiter leaves', async () => {
  const runtime = new PlaybackRuntime();
  const a = new AbortController();
  const b = new AbortController();
  let upstream;
  const run = (_ms, signal) => {
    upstream = signal;
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      }),
    );
  };
  const first = runtime.probe(
    'shared-a',
    true,
    1000,
    run,
    false,
    500,
    a.signal,
  );
  const second = runtime.probe(
    'shared-a',
    true,
    1000,
    run,
    false,
    500,
    b.signal,
  );
  await Promise.resolve();
  const cancelledFirst = expect(first).rejects.toMatchObject({
    name: 'AbortError',
  });
  const cancelledSecond = expect(second).rejects.toMatchObject({
    name: 'AbortError',
  });
  a.abort();
  expect(upstream.aborted).toBe(false);
  b.abort();
  await Promise.all([cancelledFirst, cancelledSecond]);
  expect(upstream.aborted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(runtime.snapshot().running).toBe(0);
});

test('queued recovery is removed when the owning deadline aborts', async () => {
  const runtime = new PlaybackRuntime();
  let unblock;
  const held = new Promise((resolve) => {
    unblock = resolve;
  });
  const running = [0, 1, 2].map(() =>
    runtime.probe('', true, 1000, () => held),
  );
  const wait = new AbortController();
  const network = jest.fn();
  const pending = runtime.probe(
    '',
    true,
    5000,
    network,
    false,
    4000,
    wait.signal,
  );
  expect(runtime.snapshot().queued).toBe(1);
  const cancelled = expect(pending).rejects.toMatchObject({
    name: 'TimeoutError',
  });
  wait.abort(new DOMException('18 second recovery deadline', 'TimeoutError'));
  await cancelled;
  expect(runtime.snapshot().queued).toBe(0);
  unblock({ status: 'ok' });
  await Promise.all(running);
  expect(network).not.toHaveBeenCalled();
});

it('pending windows throttle background probes but do not contribute playback throughput', () => {
  const runtime = new PlaybackRuntime();
  runtime.report('1', 'a', 123, 'starting', 100);
  runtime.report('2', 'b', 3, 'waiting', 100);
  expect(runtime.snapshot(200)).toMatchObject({
    users: 2,
    sessions: 2,
    starting: 1,
    waiting: 1,
    measured: 0,
    mbps: 0,
  });
  runtime.report('1', 'a', 2, true, 250);
  runtime.report('2', 'b', null, false, 250);
  expect(runtime.snapshot(300)).toMatchObject({
    users: 1,
    sessions: 1,
    starting: 0,
    waiting: 0,
    measured: 1,
    mbps: 2,
  });
});
