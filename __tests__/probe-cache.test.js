/* global describe, expect, it */

const {
  loadCachedSourceResults,
  loadProbeResult,
  pickCachedInitialSource,
  PROBE_CACHE_MAX_ENTRIES,
  PROBE_CACHE_TTL_MS,
  saveProbeResult,
} = require('../src/lib/player/probe-cache');

const makeStorage = () => {
  const data = {};
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
};

const measured = (quality, speedKBps, pingTime = 120) => ({
  quality,
  loadSpeed: '',
  pingTime,
  speedKBps,
  status: 'ok',
  playable: true,
});

const source = (name, host, id = '1') => ({
  source: name,
  id,
  title: 't',
  source_name: name,
  episodes: [
    `https://${host}/ep1/index.m3u8`,
    `https://${host}/ep2/index.m3u8`,
  ],
});

describe('probe cache', () => {
  it('round-trips a measured result marked fromCache', () => {
    const storage = makeStorage();
    saveProbeResult(
      's1',
      'cdn.a.com',
      measured('1080p', 900, 150),
      1000,
      storage,
    );
    const loaded = loadProbeResult('s1', 'CDN.a.com', 2000, storage);
    expect(loaded).toMatchObject({
      quality: '1080p',
      speedKBps: 900,
      pingTime: 150,
      testedAt: 1000,
      fromCache: true,
    });
    expect(loaded.loadSpeed).toBe('0.88 MB/s');
    expect(loadProbeResult('s1', 'other.com', 2000, storage)).toBeUndefined();
  });

  it('expires after 6 hours', () => {
    const storage = makeStorage();
    saveProbeResult('s1', 'a.com', measured('1080p', 900), 0, storage);
    expect(
      loadProbeResult('s1', 'a.com', PROBE_CACHE_TTL_MS - 1, storage),
    ).toBeDefined();
    expect(
      loadProbeResult('s1', 'a.com', PROBE_CACHE_TTL_MS, storage),
    ).toBeUndefined();
  });

  it('does not cache failures, unmeasured results or cache placeholders', () => {
    const storage = makeStorage();
    saveProbeResult(
      's1',
      'a.com',
      { ...measured('1080p', 900), hasError: true },
      1,
      storage,
    );
    saveProbeResult('s2', 'a.com', measured('1080p', 0), 1, storage);
    saveProbeResult(
      's3',
      'a.com',
      { ...measured('1080p', 900), fromCache: true },
      1,
      storage,
    );
    expect(storage.data).toEqual({});
  });

  it('keeps at most 200 entries, evicting the oldest', () => {
    const storage = makeStorage();
    for (let i = 0; i < PROBE_CACHE_MAX_ENTRIES + 5; i++) {
      saveProbeResult(
        `s${i}`,
        'a.com',
        measured('720p', 500),
        1000 + i,
        storage,
      );
    }
    const stored = JSON.parse(storage.data.deco_probe_cache);
    expect(Object.keys(stored)).toHaveLength(PROBE_CACHE_MAX_ENTRIES);
    expect(stored['s0|a.com']).toBeUndefined();
    expect(stored['s4|a.com']).toBeUndefined();
    expect(stored['s5|a.com']).toBeDefined();
    expect(stored[`s${PROBE_CACHE_MAX_ENTRIES + 4}|a.com`]).toBeDefined();
  });

  it('survives corrupt storage', () => {
    const storage = makeStorage();
    storage.setItem('deco_probe_cache', 'oops');
    expect(loadProbeResult('s1', 'a.com', 1, storage)).toBeUndefined();
    saveProbeResult('s1', 'a.com', measured('1080p', 900), 1, storage);
    expect(loadProbeResult('s1', 'a.com', 2, storage)).toBeDefined();
  });
});

describe('initial source pick from cache', () => {
  const sources = [
    source('slow1080', 'a.com'),
    source('fast1080', 'b.com'),
    source('ok720', 'c.com'),
    source('slow720', 'd.com'),
    source('unknown', 'e.com'),
  ];

  it('picks the best fresh tier-1/2 source without any probing', () => {
    const storage = makeStorage();
    const now = 5000;
    // 第 3 档：1080p 但偏慢；第 4 档：720p 不够快
    saveProbeResult(
      'slow1080',
      'a.com',
      measured('1080p', 200),
      now - 10,
      storage,
    );
    saveProbeResult(
      'fast1080',
      'b.com',
      measured('1080p', 1500),
      now - 10,
      storage,
    );
    saveProbeResult('ok720', 'c.com', measured('720p', 500), now - 10, storage);
    saveProbeResult(
      'slow720',
      'd.com',
      measured('720p', 100),
      now - 10,
      storage,
    );
    expect(pickCachedInitialSource(sources, 0, now, storage).source).toBe(
      'fast1080',
    );
  });

  it('falls back to a tier-2 source when no 1080p source qualifies', () => {
    const storage = makeStorage();
    saveProbeResult('slow1080', 'a.com', measured('1080p', 200), 1, storage);
    saveProbeResult('ok720', 'c.com', measured('720p', 500), 1, storage);
    expect(pickCachedInitialSource(sources, 0, 10, storage).source).toBe(
      'ok720',
    );
  });

  it('returns nothing when the cache is empty, stale or only has poor tiers', () => {
    const storage = makeStorage();
    expect(pickCachedInitialSource(sources, 0, 10, storage)).toBeUndefined();
    saveProbeResult('fast1080', 'b.com', measured('1080p', 1500), 0, storage);
    expect(
      pickCachedInitialSource(sources, 0, PROBE_CACHE_TTL_MS + 1, storage),
    ).toBeUndefined();
    const poor = makeStorage();
    saveProbeResult('slow1080', 'a.com', measured('1080p', 200), 1, poor);
    saveProbeResult('slow720', 'd.com', measured('720p', 100), 1, poor);
    expect(pickCachedInitialSource(sources, 0, 10, poor)).toBeUndefined();
  });

  it('keys the cache by the manifest host behind a signed proxy url', () => {
    const storage = makeStorage();
    saveProbeResult('p', 'cdn.example.com', measured('1080p', 900), 1, storage);
    const proxied = {
      source: 'p',
      id: '9',
      episodes: [
        `/api/proxy/m3u8-filter?url=${encodeURIComponent('https://cdn.example.com/x.m3u8')}&sig=s`,
      ],
    };
    const results = loadCachedSourceResults([proxied], 0, 10, storage);
    expect(results.get('p-9')).toMatchObject({ fromCache: true });
  });
});
