/** @jest-environment node */
/* global jest, setImmediate, beforeEach, afterEach, test, expect */
jest.mock('@/lib/config', () => ({ getConfig: async () => ({}) }));
jest.mock('@/lib/proxy-security', () => ({
  ...jest.requireActual('@/lib/proxy-security'),
  fetchWithValidatedRedirects: jest.fn(),
}));
const {
  fetchWithValidatedRedirects: fetchAsset,
} = require('@/lib/proxy-security');
const { signM3U8ProxyRequest } = require('@/lib/m3u8-proxy');
const { GET: playlist } = require('@/app/api/proxy/m3u8-filter/route');
const {
  GET: asset,
  DELETE: close,
} = require('@/app/api/proxy/m3u8-asset/route');
const { acquireMediaHost } = require('@/lib/public-http-queue');
const token = 'a'.repeat(32);
const origin = 'http://localhost';
const url = 'https://cdn.example/list.m3u8';
const signed =
  origin +
  '/api/proxy/m3u8-filter?' +
  new URLSearchParams({ url, sig: signM3U8ProxyRequest(url) });
const manifest = signed + '&pf=' + token;
const tick = () => new Promise((resolve) => setImmediate(resolve));
const headers = { 'user-agent': 'Test', cookie: 'user=A' };
const req = (path, extra = {}) =>
  new Request(path, { headers: { ...headers, ...extra } });
const state = () => globalThis.decoHlsPrefetch;
const ts = Buffer.alloc(188 * 5);
for (let i = 0; i < ts.length; i += 188) ts.set([0x47, 0x40, 0, 0x10], i);
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAEElEQVR4nGIA6D9A/wH7DwAF/gL+HSuFngAAAABJRU5ErkJggg==',
  'base64',
);
const segment = () =>
  new Response(Buffer.concat([png, ts]), {
    headers: { 'content-type': 'image/png' },
  });
const list =
  '#EXTM3U\n#EXT-X-TARGETDURATION:2\n' +
  Array.from({ length: 14 }, (_, i) => '#EXTINF:2,\npart' + i + '\n').join('') +
  '#EXT-X-ENDLIST\n';
async function load(body = list, path = manifest) {
  fetchAsset.mockResolvedValueOnce(new Response(body));
  const res = await playlist(req(path));
  return (await res.text())
    .split('\n')
    .filter((line) => line.startsWith('http'));
}
const laneCalls = (lane) =>
  fetchAsset.mock.calls.filter((c) => c[2].lane === lane);
const pending = (_url, { signal }) =>
  new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    }),
  );
let env;
beforeEach(() => {
  env = { ...process.env };
  process.env.M3U8_PREFETCH_ENABLED = 'true';
  process.env.M3U8_PREFETCH_CONCURRENCY = '4';
  process.env.M3U8_DIRECT_MEDIA = 'false';
  fetchAsset.mockReset().mockImplementation(async () => segment());
});
afterEach(async () => {
  process.env = env;
  await close(req(origin + '/api/proxy/m3u8-asset?pf=' + token));
  await tick();
  state().cooldown.clear();
  clearInterval(state().timer);
  state().timer = undefined;
  expect(state().active).toBe(0);
  expect(state().bytes).toBe(0);
});

test('default concurrency reserves the uplink for foreground playback, including seeks', async () => {
  delete process.env.M3U8_PREFETCH_CONCURRENCY;
  const rows = await load();
  for (const index of [0, 1, 8]) {
    const response = await asset(req(rows[index]));
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    await tick();
    expect(laneCalls('prefetch')).toHaveLength(0);
  }
});

test('only opted-in VOD, after master selection, registers the final segment order', async () => {
  expect((await load(list, signed)).join()).not.toContain('pfid');
  for (const body of [
    list.replace('#EXT-X-ENDLIST', ''),
    ...[
      '#EXT-X-BYTERANGE:120@0',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-PART:DURATION=0.5,URI="x"',
    ].map((tag) => list.replace('#EXTM3U', '#EXTM3U\n' + tag)),
  ]) {
    expect((await load(body)).join()).not.toContain('pfid');
  }
  const [child] = await load(
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300000\nlow.m3u8\n',
  );
  expect(new URL(child).searchParams.get('pf')).toBe(token);
  const rows = await load(
    list.replace(
      '#EXTM3U',
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="secret.key"',
    ),
    child,
  );
  expect(rows).toHaveLength(14);
  expect(rows[0]).toContain('pfid=');
  expect(laneCalls('prefetch')).toHaveLength(0);
  process.env.M3U8_PREFETCH_ENABLED = 'false';
  expect((await load()).join()).not.toContain('pfid');
});

test('rolling window caches only the next eight, restores PNG on full range, and skips real ranges', async () => {
  const rows = await load();
  const first = await asset(req(rows[0]));
  expect(first.headers.get('X-DecoTV-Prefetch')).toBe('miss');
  await tick();
  expect(laneCalls('prefetch')).toHaveLength(8);
  expect(laneCalls('prefetch').map((c) => c[0])).toEqual(
    Array.from({ length: 8 }, (_, i) => 'https://cdn.example/part' + (i + 1)),
  );
  const hit = await asset(req(rows[1], { Range: 'bytes=0-' }));
  expect(hit.headers.get('X-DecoTV-Prefetch')).toBe('hit');
  expect(hit.headers.get('content-type')).toBe('video/mp2t');
  expect(Buffer.from(await hit.arrayBuffer())).toEqual(ts);
  expect(hit.headers.get('content-length')).toBe(String(ts.length));
  expect(
    fetchAsset.mock.calls.filter((c) => c[0].endsWith('/part1')),
  ).toHaveLength(1);
  await tick();
  fetchAsset.mockResolvedValueOnce(
    new Response(ts.subarray(0, 20), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-19/940' },
    }),
  );
  const partial = await asset(req(rows[1], { Range: 'bytes=0-19' }));
  expect(partial.status).toBe(206);
  expect(partial.headers.has('X-DecoTV-Prefetch')).toBe(false);
  expect((await partial.arrayBuffer()).byteLength).toBe(20);
});

test('validates signature and playlist membership and separates authorization contexts', async () => {
  const rows = await load();
  await asset(req(rows[0]));
  await tick();
  expect((await asset(req(rows[1].replace('sig=', 'sig=z')))).status).toBe(403);
  for (const request of [
    req(rows[1], { cookie: 'user=B' }),
    req(rows[1].replace('pi=1', 'pi=3')),
    req(rows[1], { authorization: 'other' }),
  ]) {
    expect((await asset(request)).headers.has('X-DecoTV-Prefetch')).toBe(false);
  }
  expect(laneCalls('prefetch')).toHaveLength(8);
});

test('a waiting player shares the prefetch, seek and source disposal cancel old jobs', async () => {
  const rows = await load();
  let finish;
  fetchAsset.mockImplementation((url, init, opt) =>
    opt.lane === 'media'
      ? segment()
      : url.endsWith('/part1')
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : pending(url, init),
  );
  await asset(req(rows[0]));
  expect(state().active).toBe(3);
  const second = asset(req(rows[1]));
  finish(segment());
  expect((await second).headers.get('X-DecoTV-Prefetch')).toBe('join');
  const old = laneCalls('prefetch').slice(1);
  expect(
    fetchAsset.mock.calls.filter((c) => c[0].endsWith('/part1')),
  ).toHaveLength(1);
  await asset(req(rows[10]));
  expect(old.every((c) => c[1].signal.aborted)).toBe(true);
  await close(req(origin + '/api/proxy/m3u8-asset?pf=' + token));
  expect(laneCalls('prefetch').slice(-1)[0][1].signal.aborted).toBe(true);
  expect(state().sessions.size).toBe(0);
});

test.each([403, 429])(
  'status %i stops speculative traffic and leaves normal requests available',
  async (status) => {
    const rows = await load();
    fetchAsset.mockImplementation((url, init, opt) =>
      opt.lane === 'media'
        ? segment()
        : url.endsWith('/part1')
          ? new Response(null, { status })
          : pending(url, init),
    );
    await asset(req(rows[0]));
    await tick();
    expect(state().active).toBe(0);
    const count = laneCalls('prefetch').length;
    const res = await asset(req(rows[1]));
    expect(res.status).toBe(200);
    expect(res.headers.get('X-DecoTV-Prefetch')).toBe('miss');
    expect(laneCalls('prefetch')).toHaveLength(count);
  },
);

test('reserves in-flight memory and never stores partial responses', async () => {
  process.env.M3U8_PREFETCH_CACHE_MB = '4';
  const rows = await load();
  fetchAsset.mockImplementation((url, init, opt) =>
    opt.lane === 'media'
      ? segment()
      : url.endsWith('/part1')
        ? new Response('partial', { status: 206 })
        : pending(url, init),
  );
  await asset(req(rows[0]));
  await tick();
  expect(state().active).toBe(1);
  expect(state().bytes).toBe(0);
  expect((await asset(req(rows[1]))).headers.get('X-DecoTV-Prefetch')).toBe(
    'miss',
  );
});

test('host cap reserves foreground capacity and releases queued requests', async () => {
  const signal = new AbortController().signal;
  const releases = await Promise.all(
    Array.from({ length: 5 }, () => acquireMediaHost('host', true, signal)),
  );
  await expect(acquireMediaHost('host', true, signal)).rejects.toMatchObject({
    code: 'overloaded',
  });
  releases.push(await acquireMediaHost('host', false, signal));
  const next = jest.fn();
  const wait = acquireMediaHost('host', false, signal).then((release) => {
    next();
    release();
  });
  await tick();
  expect(next).not.toHaveBeenCalled();
  releases.forEach((release) => release());
  await wait;
  expect(next).toHaveBeenCalledTimes(1);
});

test('bounded lookahead survives an in-window seek and expires after idle', async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  try {
    const rows = await load();
    await asset(req(rows[0]));
    await tick();
    const jumped = await asset(req(rows[5]));
    expect(jumped.headers.get('X-DecoTV-Prefetch')).toBe('hit');
    expect(
      fetchAsset.mock.calls.filter((c) => c[0].endsWith('/part5')),
    ).toHaveLength(1);
    await tick();
    expect(state().bytes).toBeGreaterThan(0);
    await jest.advanceTimersByTimeAsync(25000);
    expect(state().bytes).toBe(0);
    await jest.advanceTimersByTimeAsync(300000);
    expect(state().sessions.size).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test('hard limits, TTL and full foreground retry after an incomplete prefetch', async () => {
  process.env.M3U8_PREFETCH_CONCURRENCY = '99';
  process.env.M3U8_PREFETCH_GLOBAL_CONCURRENCY = '2';
  process.env.M3U8_PREFETCH_TTL_SECONDS = '1';
  const rows = await load();
  fetchAsset.mockImplementation((url, init, opt) =>
    opt.lane === 'prefetch' && url.endsWith('/part1')
      ? new Response('short', { headers: { 'content-length': '100' } })
      : segment(),
  );
  const initial = asset(req(rows[0]));
  expect(state().active).toBe(2);
  await initial;
  await tick();
  expect((await asset(req(rows[1]))).headers.get('X-DecoTV-Prefetch')).toBe(
    'miss',
  );
  await tick();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 1200);
  try {
    expect((await asset(req(rows[2]))).headers.get('X-DecoTV-Prefetch')).toBe(
      'miss',
    );
  } finally {
    clock.mockRestore();
  }
});
