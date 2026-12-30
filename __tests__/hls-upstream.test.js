/** @jest-environment node */
/* global jest, afterEach, describe, test, it, expect */
jest.mock('@/lib/config', () => ({ getConfig: async () => ({}) }));
jest.mock('@/lib/proxy-security', () => ({
  ...jest.requireActual('@/lib/proxy-security'),
  fetchWithValidatedRedirects: jest.fn(),
}));
const {
  fetchWithValidatedRedirects: upstream,
} = require('@/lib/proxy-security');
const { signM3U8ProxyRequest } = require('@/lib/m3u8-proxy');
const { GET: asset } = require('@/app/api/proxy/m3u8-asset/route');
const { GET: playlist } = require('@/app/api/proxy/m3u8-filter/route');
const { mediaBudget } = require('@/lib/hls-upstream');
const {
  mediaBackoffSeconds,
  recordMediaLimit,
  retryAfterSeconds,
} = require('@/lib/media-backoff');

afterEach(() => {
  upstream.mockReset();
  jest.restoreAllMocks();
});
describe.each([
  ['m3u8-filter', playlist],
  ['m3u8-asset', asset],
])('%s', (name, handler) => {
  const send = () => {
    const url = 'https://cdn.example/path/asset';
    const referer = 'https://cdn.example/player/index.html';
    const params = new URLSearchParams({
      url,
      referer,
      sig: signM3U8ProxyRequest(url, referer),
    });
    return handler(
      new Request('https://tv.example/api/proxy/' + name + '?' + params),
    );
  };
  test.each([404, 410, 429, 500, 502, 503, 504])(
    'one upstream request for %i and no discarded response leaks',
    async (status) => {
      const cancel = jest.fn();
      upstream.mockResolvedValue(
        new Response(new ReadableStream({ cancel }), {
          status,
          headers: { 'retry-after': '7' },
        }),
      );
      const r = await send();
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalled();
      expect(r.status).toBe(status >= 500 ? 502 : status);
      expect(r.headers.get('retry-after')).toBe(status === 429 ? '7' : null);
      if (status === 429)
        expect(await r.json()).toMatchObject({
          status: 429,
          errorKind: 'upstream-rate-limited',
        });
    },
  );
  it('never rotates headers on a transport timeout', async () => {
    upstream.mockRejectedValue(new Error('timeout'));
    expect((await send()).status).toBe(504);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
  it('only changes effective contexts on refusal and shares one deadline', async () => {
    let now = 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    upstream.mockImplementation(async () => {
      now += 250;
      return new Response(null, { status: 403 });
    });
    expect((await send()).status).toBe(403);
    const calls = upstream.mock.calls;
    expect(calls).toHaveLength(3);
    const contexts = new Set(
      calls.map(([, init]) => {
        const h = init.headers;
        return [
          h.Referer && new URL(h.Referer).origin,
          h.Origin,
          h['User-Agent'],
        ].join('|');
      }),
    );
    expect(contexts.size).toBe(calls.length);
    expect(calls.at(-1)[2].timeoutMs).toBe(calls[0][2].timeoutMs - 500);
  });
});
it('never issues another attempt after deadline', () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(100);
  const remaining = mediaBudget(500);
  now.mockReturnValue(600);
  expect(remaining).toThrow('timeout');
});
it('shares a bounded 429 cooldown across requests to the affected host only', () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
  expect(retryAfterSeconds('bad')).toBe(5);
  expect(retryAfterSeconds('9999')).toBe(120);
  expect(retryAfterSeconds(new Date(10000).toUTCString())).toBe(9);
  expect(recordMediaLimit('cdn.example', '5')).toBe(5);
  now.mockReturnValue(3400);
  expect(mediaBackoffSeconds('cdn.example')).toBe(3);
  expect(mediaBackoffSeconds('backup.example')).toBe(0);
  expect(recordMediaLimit('cdn.example', '1')).toBe(3);
  now.mockReturnValue(6000);
  expect(mediaBackoffSeconds('cdn.example')).toBe(0);
});
