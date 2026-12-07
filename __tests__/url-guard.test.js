/**
 * @jest-environment node
 */
/* global afterEach, beforeEach, describe, expect, it, jest */

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));

const { lookup } = require('node:dns/promises');
const {
  BLOCKED_URL_MESSAGE,
  BlockedUrlError,
  guardedFetch,
} = require('../src/lib/url-guard');
const { probeVideoSource } = require('../src/lib/source-heartbeat');

const redirect = (location, status = 302) =>
  new Response(null, { status, headers: { location } });
const json = (data) => new Response(JSON.stringify(data), { status: 200 });

describe('url-guard', () => {
  const realFetch = global.fetch;
  let fetchMock;

  beforeEach(() => {
    lookup.mockReset();
    lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('follows redirects manually and checks every hop', async () => {
    fetchMock
      .mockResolvedValueOnce(redirect('https://cdn.example.com/x'))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const resp = await guardedFetch('https://a.example.com/start');
    expect(await resp.text()).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      fetchMock.mock.calls.every(([, init]) => init.redirect === 'manual'),
    ).toBe(true);
  });

  it('blocks a redirect to 127.0.0.1 before requesting it', async () => {
    fetchMock.mockResolvedValueOnce(redirect('http://127.0.0.1:8080/admin'));
    await expect(
      guardedFetch('https://a.example.com/start'),
    ).rejects.toBeInstanceOf(BlockedUrlError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('blocks private literal targets and hostnames that resolve to private IPs', async () => {
    await expect(guardedFetch('http://10.0.0.5/x')).rejects.toThrow(
      BLOCKED_URL_MESSAGE,
    );
    await expect(guardedFetch('file:///etc/passwd')).rejects.toThrow(
      BLOCKED_URL_MESSAGE,
    );
    lookup.mockResolvedValue([{ address: '192.168.1.9', family: 4 }]);
    await expect(guardedFetch('https://rebind.example.com/x')).rejects.toThrow(
      BLOCKED_URL_MESSAGE,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives up after 5 redirects', async () => {
    fetchMock.mockImplementation(async () =>
      redirect('https://loop.example.com/'),
    );
    await expect(guardedFetch('https://loop.example.com/')).rejects.toThrow(
      '重定向',
    );
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('probe: api redirecting to link-local metadata address is invalid', async () => {
    fetchMock.mockResolvedValueOnce(
      redirect('http://169.254.169.254/latest/meta-data'),
    );
    const result = await probeVideoSource(
      { key: 'k', name: 'K', api: 'https://api.example.com/vod' },
      2000,
    );
    expect(result).toMatchObject({
      valid: false,
      message: BLOCKED_URL_MESSAGE,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('probe: m3u8 url in the api response pointing to 10.x is blocked', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        list: [{ vod_play_url: 'HD$http://10.1.2.3/secret/index.m3u8' }],
      }),
    );
    const result = await probeVideoSource(
      { key: 'k', name: 'K', api: 'https://api.example.com/vod' },
      2000,
    );
    expect(result).toMatchObject({
      valid: false,
      message: BLOCKED_URL_MESSAGE,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1); // 只请求了 api，没碰 10.x
  });

  it('probe: segment url inside the playlist pointing to localhost is blocked', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({
          list: [{ vod_play_url: 'HD$https://v.example.com/a/index.m3u8' }],
        }),
      )
      .mockResolvedValueOnce(
        new Response('#EXTM3U\n#EXTINF:4,\nhttp://localhost:6379/seg.ts\n', {
          status: 200,
        }),
      );
    const result = await probeVideoSource(
      { key: 'k', name: 'K', api: 'https://api.example.com/vod' },
      2000,
    );
    expect(result).toMatchObject({
      valid: false,
      message: BLOCKED_URL_MESSAGE,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
