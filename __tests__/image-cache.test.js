/**
 * @jest-environment node
 */
/* global afterEach, beforeEach, describe, expect, it, jest */

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lookup } = require('node:dns/promises');
const {
  IMAGE_CACHE_TTL_MS,
  IMAGE_MAX_BYTES,
  downloadImage,
  fetchImageCached,
  imageCacheKey,
  isCacheExpired,
  pickEvictions,
  readImageCache,
  sweepImageCache,
} = require('../src/lib/image-cache');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const okImage = (body = PNG, type = 'image/png', headers = {}) =>
  new Response(body, {
    status: 200,
    headers: { 'content-type': type, ...headers },
  });

describe('pure helpers', () => {
  it('cache key is the sha256 of the url', () => {
    expect(imageCacheKey('a')).toBe(
      'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
    );
    expect(imageCacheKey('a')).not.toBe(imageCacheKey('b'));
  });

  it('expires after 30 days', () => {
    expect(isCacheExpired(1000, 1000 + IMAGE_CACHE_TTL_MS - 1)).toBe(false);
    expect(isCacheExpired(1000, 1000 + IMAGE_CACHE_TTL_MS)).toBe(true);
    expect(isCacheExpired(NaN, 1)).toBe(true);
  });

  it('evicts oldest mtime first until under the limit', () => {
    const entries = [
      { name: 'new', size: 40, mtimeMs: 300 },
      { name: 'old', size: 40, mtimeMs: 100 },
      { name: 'mid', size: 40, mtimeMs: 200 },
    ];
    expect(pickEvictions(entries, 120)).toEqual([]);
    expect(pickEvictions(entries, 100).map((e) => e.name)).toEqual(['old']);
    expect(pickEvictions(entries, 50).map((e) => e.name)).toEqual([
      'old',
      'mid',
    ]);
  });
});

describe('image download and disk cache', () => {
  const realFetch = global.fetch;
  let dir;
  let fetchMock;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-cache-'));
    process.env.IMAGE_CACHE_DIR = dir;
    lookup.mockReset();
    lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });
  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.IMAGE_CACHE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rejects private addresses without fetching', async () => {
    await expect(downloadImage('http://127.0.0.1/a.png')).rejects.toMatchObject(
      { status: 400 },
    );
    await expect(downloadImage('http://10.0.0.1/a.png')).rejects.toMatchObject({
      status: 400,
    });
    lookup.mockResolvedValue([{ address: '192.168.1.5', family: 4 }]);
    await expect(
      downloadImage('https://rebind.example.com/a.png'),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a redirect to a private address', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/x' },
      }),
    );
    await expect(
      downloadImage('https://a.example.com/a.png'),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects non-image and svg responses', async () => {
    fetchMock.mockResolvedValueOnce(okImage('<html/>', 'text/html'));
    await expect(
      downloadImage('https://a.example.com/a'),
    ).rejects.toMatchObject({ status: 415 });
    fetchMock.mockResolvedValueOnce(okImage('<svg/>', 'image/svg+xml'));
    await expect(
      downloadImage('https://a.example.com/a.svg'),
    ).rejects.toMatchObject({ status: 415 });
    fetchMock.mockResolvedValueOnce(okImage(PNG, ''));
    await expect(
      downloadImage('https://a.example.com/b'),
    ).rejects.toMatchObject({ status: 415 });
  });

  it('rejects images over the size limit (declared and streamed)', async () => {
    fetchMock.mockResolvedValueOnce(
      okImage(PNG, 'image/png', {
        'content-length': String(IMAGE_MAX_BYTES + 1),
      }),
    );
    await expect(
      downloadImage('https://a.example.com/big.png'),
    ).rejects.toMatchObject({ status: 413 });

    fetchMock.mockResolvedValueOnce(
      okImage(Buffer.alloc(IMAGE_MAX_BYTES + 1), 'image/png'),
    );
    await expect(
      downloadImage('https://a.example.com/big2.png'),
    ).rejects.toMatchObject({ status: 413 });
  });

  it('returns 502 for upstream failures and does not cache them', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 404 }));
    await expect(
      fetchImageCached('https://a.example.com/missing.png'),
    ).rejects.toMatchObject({ status: 502 });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('serves the second request from disk', async () => {
    const url = 'https://a.example.com/ok.png';
    fetchMock.mockResolvedValueOnce(okImage());
    const first = await fetchImageCached(url);
    expect(first.cacheHit).toBe(false);
    const second = await fetchImageCached(url);
    expect(second.cacheHit).toBe(true);
    expect(second.contentType).toBe('image/png');
    expect(Buffer.compare(second.buffer, PNG)).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir)).toEqual([imageCacheKey(url)]);
  });

  it('ignores expired entries and sweeps old files', async () => {
    const url = 'https://a.example.com/old.png';
    fetchMock.mockResolvedValueOnce(okImage());
    await fetchImageCached(url);
    expect(
      await readImageCache(url, Date.now() + IMAGE_CACHE_TTL_MS + 1000),
    ).toBeNull();
    await sweepImageCache(Date.now() + IMAGE_CACHE_TTL_MS + 1000);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('dedupes concurrent downloads of the same url', async () => {
    fetchMock.mockImplementation(async () => okImage());
    const url = 'https://a.example.com/same.png';
    await Promise.all([fetchImageCached(url), fetchImageCached(url)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
