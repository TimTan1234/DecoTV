/** @jest-environment node */
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
jest.mock('node:https', () => ({ request: jest.fn() }));
const { lookup } = require('node:dns/promises');
const { request } = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable, PassThrough } = require('node:stream');
const { gzipSync } = require('node:zlib');
const { fetchPublicHttp } = require('../src/lib/public-http');

const target = 'https://fixture.example/config?token=hidden';
const limits = { timeoutMs: 1000, maxBytes: 1024 };
function response({
  body = 'ok',
  status = 200,
  headers = {},
  stall = false,
} = {}) {
  return (url, init, done) => {
    const outgoing = new EventEmitter();
    outgoing.end = () => {
      const message = stall
        ? new PassThrough()
        : Readable.from([Buffer.from(body)]);
      message.headers = headers;
      message.statusCode = status;
      done(message);
    };
    return outgoing;
  };
}
beforeEach(() => {
  jest.resetAllMocks();
  lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  request.mockImplementation(response());
});

test('pins the vetted DNS result and preserves destination hostname for TLS and Host', async () => {
  const result = await fetchPublicHttp(target, limits);
  expect(await result.text()).toBe('ok');
  const [url, options] = request.mock.calls[0];
  expect(url.hostname).toBe('fixture.example');
  expect(options.agent).toBe(false);
  const callback = jest.fn();
  options.lookup('fixture.example', { family: 4 }, callback);
  expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  expect(lookup).toHaveBeenCalledTimes(1);
});

test.each([
  'http://127.0.0.1/',
  'http://169.254.169.254/',
  'http://[::ffff:127.0.0.1]/',
  'http://[64:ff9b::a9fe:a9fe]/',
  'file:///fixture',
  'https://user:secret@fixture.example/',
])('rejects unsafe endpoint %s', async (url) => {
  await expect(fetchPublicHttp(url, limits)).rejects.toMatchObject({
    code: 'unsafe',
  });
  expect(request).not.toHaveBeenCalled();
});

test('denies a publicly named host with mixed public and private DNS answers', async () => {
  lookup.mockResolvedValue([
    { address: '93.184.216.34', family: 4 },
    { address: '10.1.2.3', family: 4 },
  ]);
  await expect(fetchPublicHttp(target, limits)).rejects.toMatchObject({
    code: 'unsafe',
  });
  expect(request).not.toHaveBeenCalled();
});

test('rechecks a redirect before connection and never exposes the original query in the error', async () => {
  request.mockImplementationOnce(
    response({
      status: 302,
      headers: { location: 'https://internal.example/redirect' },
    }),
  );
  lookup
    .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    .mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }]);
  await expect(fetchPublicHttp(target, limits)).rejects.toMatchObject({
    code: 'unsafe',
    message: 'unsafe',
  });
  expect(request).toHaveBeenCalledTimes(1);
});

test('strips authentication and secrets and clears context on a cross-origin hop', async () => {
  request.mockImplementationOnce(
    response({
      status: 307,
      headers: { location: 'https://mirror.example/a' },
    }),
  );
  const result = await fetchPublicHttp(target, {
    ...limits,
    contextHeaders: true,
    headers: {
      Cookie: 'session=secret',
      Authorization: 'Bearer secret',
      Referer: 'https://fixture.example/watch?secret=1',
      Origin: 'https://fixture.example',
    },
  });
  expect(result.url).toBe('https://mirror.example/a');
  expect(request.mock.calls[0][1].headers).toMatchObject({
    origin: 'https://fixture.example',
    referer: 'https://fixture.example/',
  });
  expect(request.mock.calls[1][1].headers).toEqual({
    'accept-encoding': 'gzip, deflate, br',
  });
});

test('limits both wire and decompressed response sizes', async () => {
  request.mockImplementationOnce(response({ body: Buffer.alloc(2048) }));
  await expect(
    fetchPublicHttp(target, { ...limits, maxWireBytes: 512 }),
  ).rejects.toMatchObject({ code: 'limit' });
  request.mockImplementationOnce(
    response({
      body: gzipSync(Buffer.alloc(2048)),
      headers: { 'content-encoding': 'gzip' },
    }),
  );
  await expect(fetchPublicHttp(target, limits)).rejects.toMatchObject({
    code: 'limit',
  });
});

test('times out a stalled body after receiving headers', async () => {
  request.mockImplementationOnce(response({ stall: true }));
  await expect(
    fetchPublicHttp(target, { ...limits, timeoutMs: 30 }),
  ).rejects.toMatchObject({ code: 'timeout' });
});

test('allows the exact trusted private origin and blocks a redirect to a different private origin', async () => {
  lookup.mockResolvedValue([{ address: '10.0.1.2', family: 4 }]);
  const options = { ...limits, trustedOrigin: 'https://fixture.example' };
  expect((await fetchPublicHttp(target, options)).ok).toBe(true);
  request.mockImplementationOnce(
    response({
      status: 301,
      headers: { location: 'https://elsewhere.example/a' },
    }),
  );
  await expect(fetchPublicHttp(target, options)).rejects.toMatchObject({
    code: 'unsafe',
  });
});

const { probeVideoSource } = require('../src/lib/source-heartbeat');
const { PublicHttpError } = require('../src/lib/public-http-queue');
const tick = () => new Promise((resolve) => setImmediate(resolve));

function controlledResponses() {
  const hanging = [];
  request.mockImplementation((url, options, done) => {
    const outgoing = new EventEmitter();
    outgoing.end = () => {
      const message = new PassThrough();
      message.statusCode = 200;
      message.headers = {};
      hanging.push({ url, message, options });
      done(message);
    };
    return outgoing;
  });
  return hanging;
}

test('40 simultaneous CMS requests queue FIFO while playback and background use independent slots', async () => {
  const pending = controlledResponses();
  const jobs = Array.from({ length: 40 }, (_, index) =>
    fetchPublicHttp(`https://fixture.example/api/${index}`, limits),
  );
  await tick();
  expect(pending).toHaveLength(32);
  const media = fetchPublicHttp(target, { ...limits, lane: 'media' });
  const recovery = fetchPublicHttp(target, { ...limits, lane: 'recovery' });
  const maintenance = Array.from({ length: 7 }, () =>
    fetchPublicHttp(target, { ...limits, lane: 'maintenance' }),
  );
  const subscriptions = Array.from({ length: 3 }, () =>
    fetchPublicHttp(target, { ...limits, lane: 'subscription' }),
  );
  await tick();
  expect(pending).toHaveLength(42);
  pending.slice(32).forEach(({ message }) => message.end('independent'));
  pending.slice(0, 8).forEach(({ message }) => message.end('first'));
  await tick();
  expect(
    pending
      .slice(42)
      .filter(({ url }) => url.pathname.startsWith('/api/'))
      .map(({ url }) => url.pathname),
  ).toEqual(Array.from({ length: 8 }, (_, index) => '/api/' + (32 + index)));
  pending.forEach(({ message }) => {
    if (!message.writableEnded) message.end('done');
  });
  expect(
    await Promise.all([
      ...jobs,
      media,
      recovery,
      ...maintenance,
      ...subscriptions,
    ]),
  ).toHaveLength(52);
});

test('queue expiry and cancellation never reach an upstream; streamed cancellation and disconnect release slots', async () => {
  const pending = controlledResponses();
  const handles = new AbortController();
  const held = Array.from({ length: 2 }, () =>
    fetchPublicHttp(target, {
      ...limits,
      signal: handles.signal,
      lane: 'subscription',
      stream: true,
    }),
  );
  const active = await Promise.all(held);
  const cancel = new AbortController();
  const stale = fetchPublicHttp(target, {
    ...limits,
    lane: 'subscription',
    signal: cancel.signal,
  });
  const timed = fetchPublicHttp(target, {
    ...limits,
    lane: 'subscription',
    timeoutMs: 35,
  });
  const cancelled = expect(stale).rejects.toMatchObject({ code: 'cancelled' });
  const overdue = expect(timed).rejects.toMatchObject({ code: 'overloaded' });
  cancel.abort();
  await Promise.all([cancelled, overdue]);
  expect(pending).toHaveLength(2);
  const next = fetchPublicHttp(target, { ...limits, lane: 'subscription' });
  await active[0].body.cancel();
  await tick();
  expect(pending).toHaveLength(3);
  pending[2].message.destroy(new Error('socket disconnected'));
  await expect(next).rejects.toMatchObject({ code: 'network' });
  const replacement = fetchPublicHttp(target, {
    ...limits,
    lane: 'subscription',
  });
  await tick();
  pending[3].message.end('released');
  expect(await (await replacement).text()).toBe('released');
  handles.abort();
  await expect(active[1].text()).rejects.toMatchObject({ code: 'cancelled' });
});

test.each(['overloaded', 'cancelled'])(
  'local %s is a skipped heartbeat for both catalog and media',
  async (code) => {
    const failed = async () => {
      throw new PublicHttpError(code);
    };
    const site = {
      key: 'probe',
      name: 'probe',
      api: 'https://fixture.example/api',
    };
    await expect(
      probeVideoSource(site, 50, { cms: failed, media: failed }),
    ).resolves.toMatchObject({ skipped: true, status: 'skipped' });
    const cms = async () =>
      Response.json({
        list: [{ vod_play_url: 'Episode$https://fixture.example/video.m3u8' }],
      });
    await expect(
      probeVideoSource(site, 50, { cms, media: failed }),
    ).resolves.toMatchObject({ skipped: true, status: 'skipped' });
  },
);

test('queue has a bounded wait list and foreground deadline applies across it', async () => {
  const { createHttpLane } = require('../src/lib/public-http-queue');
  const lane = createHttpLane(1, 1);
  const controller = new AbortController();
  const release = await lane(controller.signal);
  const waiting = lane(controller.signal);
  await expect(lane(new AbortController().signal)).rejects.toMatchObject({
    code: 'overloaded',
  });
  const expired = expect(waiting).rejects.toMatchObject({ code: 'overloaded' });
  controller.abort(new DOMException('Recovery deadline', 'TimeoutError'));
  await expired;
  release();
  (await lane(new AbortController().signal))();
});
