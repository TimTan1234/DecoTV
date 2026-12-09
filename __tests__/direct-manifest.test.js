/* global afterEach, beforeEach, describe, expect, it */

const {
  extractDirectManifestUrl,
  filterPlaylistInBrowser,
  getManifestHost,
  isClientDirectConfigured,
  isProxyRequiredHost,
  isSamePlayerMedia,
  markProxyRequiredHost,
  parseClientDirectFlag,
  PROXY_HOST_TTL_MS,
} = require('../src/lib/player/direct-manifest');
const {
  DEFAULT_AD_FILTER_CONFIG,
  filterM3U8WithBypass,
} = require('../src/lib/ad-filter');
const { getBaseUrl, resolveUrl } = require('../src/lib/m3u8-url');
const {
  preconnectManifest,
  preconnectUrl,
  resetPreconnectedForTest,
} = require('../src/lib/player/preconnect');

const UPSTREAM = 'https://cdn.example.com/v/index.m3u8?token=a b';
const proxyUrl = (upstream = UPSTREAM, extra = '&sig=abc') =>
  `https://tv.example.com/api/proxy/m3u8-filter?url=${encodeURIComponent(upstream)}${extra}`;

describe('extractDirectManifestUrl', () => {
  it('returns the original url from a signed filter-proxy url', () => {
    expect(extractDirectManifestUrl(proxyUrl())).toBe(UPSTREAM);
    expect(
      extractDirectManifestUrl(
        `/api/proxy/m3u8-filter?url=${encodeURIComponent(UPSTREAM)}&referer=x&sig=abc`,
      ),
    ).toBe(UPSTREAM);
  });

  it('returns null for anything that is not a signed proxy url', () => {
    // 原样使用：普通地址、未签名、非 http(s)、别的代理路径、代理套代理
    expect(extractDirectManifestUrl(UPSTREAM)).toBeNull();
    expect(extractDirectManifestUrl(proxyUrl(UPSTREAM, ''))).toBeNull();
    expect(
      extractDirectManifestUrl(proxyUrl('javascript:alert(1)')),
    ).toBeNull();
    expect(extractDirectManifestUrl(proxyUrl('/relative.m3u8'))).toBeNull();
    expect(
      extractDirectManifestUrl(
        `https://tv.example.com/api/proxy/m3u8?url=${encodeURIComponent(UPSTREAM)}&sig=a`,
      ),
    ).toBeNull();
    expect(
      extractDirectManifestUrl(
        proxyUrl('https://tv.example.com/api/proxy/m3u8-filter?url=x&sig=y'),
      ),
    ).toBeNull();
    expect(extractDirectManifestUrl('')).toBeNull();
  });

  it('skips http manifests on https pages (mixed content)', () => {
    const http = proxyUrl('http://cdn.example.com/v.m3u8');
    expect(extractDirectManifestUrl(http, 'https:')).toBeNull();
    expect(extractDirectManifestUrl(http, 'http:')).toBe(
      'http://cdn.example.com/v.m3u8',
    );
  });

  it('getManifestHost resolves through the proxy wrapper', () => {
    expect(getManifestHost(proxyUrl())).toBe('cdn.example.com');
    expect(getManifestHost('https://other.example.com/a.m3u8')).toBe(
      'other.example.com',
    );
  });
});

describe('isSamePlayerMedia', () => {
  afterEach(() => {
    delete window.RUNTIME_CONFIG;
  });

  it('treats identical play urls as the same media', () => {
    expect(isSamePlayerMedia(proxyUrl(), proxyUrl())).toBe(true);
    expect(isSamePlayerMedia(proxyUrl(), '')).toBe(false);
    expect(
      isSamePlayerMedia(proxyUrl(), proxyUrl(UPSTREAM, '&referer=x&sig=def')),
    ).toBe(false);
  });

  it('compares the direct manifest when client direct is on', () => {
    window.RUNTIME_CONFIG = { M3U8_CLIENT_DIRECT: true };
    // 两个源共用同一个 CDN 地址，只是签名不同：播放器加载的是同一个直连地址
    expect(
      isSamePlayerMedia(proxyUrl(), proxyUrl(UPSTREAM, '&referer=x&sig=def')),
    ).toBe(true);
    expect(
      isSamePlayerMedia(
        proxyUrl(),
        proxyUrl('https://cdn.example.com/other.m3u8'),
      ),
    ).toBe(false);
  });
});

describe('client direct flag', () => {
  it('M3U8_CLIENT_DIRECT defaults to true and can be turned off', () => {
    expect(parseClientDirectFlag(undefined)).toBe(true);
    expect(parseClientDirectFlag('true')).toBe(true);
    for (const off of ['false', '0', 'OFF', ' false ']) {
      expect(parseClientDirectFlag(off)).toBe(false);
    }
  });

  it('is only configured when media segments are direct too', () => {
    expect(isClientDirectConfigured({ M3U8_DIRECT_MEDIA: 'true' })).toBe(true);
    expect(isClientDirectConfigured({})).toBe(false);
    expect(
      isClientDirectConfigured({
        M3U8_DIRECT_MEDIA: 'true',
        M3U8_CLIENT_DIRECT: 'false',
      }),
    ).toBe(false);
  });
});

describe('proxy-required host record', () => {
  const makeStorage = () => {
    const data = {};
    return {
      getItem: (key) => (key in data ? data[key] : null),
      setItem: (key, value) => {
        data[key] = value;
      },
    };
  };

  it('remembers a host for 24 hours then expires', () => {
    const storage = makeStorage();
    const t0 = 1_000_000;
    expect(isProxyRequiredHost('cdn.example.com', t0, storage)).toBe(false);
    markProxyRequiredHost('CDN.example.com', t0, storage);
    expect(isProxyRequiredHost('cdn.example.com', t0 + 1000, storage)).toBe(
      true,
    );
    expect(
      isProxyRequiredHost(
        'cdn.example.com',
        t0 + PROXY_HOST_TTL_MS - 1,
        storage,
      ),
    ).toBe(true);
    expect(
      isProxyRequiredHost('cdn.example.com', t0 + PROXY_HOST_TTL_MS, storage),
    ).toBe(false);
    expect(isProxyRequiredHost('other.example.com', t0, storage)).toBe(false);
  });

  it('prunes expired hosts on write and survives broken storage', () => {
    const storage = makeStorage();
    markProxyRequiredHost('old.example.com', 0, storage);
    markProxyRequiredHost('new.example.com', PROXY_HOST_TTL_MS + 5, storage);
    expect(JSON.parse(storage.getItem('deco_m3u8_proxy_hosts'))).toEqual({
      'new.example.com': PROXY_HOST_TTL_MS + 5,
    });
    storage.setItem('deco_m3u8_proxy_hosts', '{not json');
    expect(isProxyRequiredHost('x.example.com', 1, storage)).toBe(false);
    expect(isProxyRequiredHost('x.example.com', 1, null)).toBe(false);
  });
});

describe('browser ad filter matches the server pipeline', () => {
  // 服务器：相对地址变绝对地址 → filterM3U8WithBypass；浏览器直连必须得到同样的结果
  const playlistUrl = 'https://cdn.example.com/movie/index.m3u8';
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:10'];
  for (let i = 0; i < 12; i++) lines.push('#EXTINF:10.0,', `seg${i}.ts`);
  lines.push(
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:6.0,',
    'https://vip.ffzyad.com/casino-roll.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:10.0,',
    '../tail/seg-last.ts',
    '#EXT-X-ENDLIST',
  );
  const playlist = lines.join('\n');

  const serverResult = (content) => {
    const base = getBaseUrl(playlistUrl);
    const rewritten = content
      .split('\n')
      .map((raw) => {
        const line = raw.trimEnd();
        return line && !line.startsWith('#') ? resolveUrl(base, line) : line;
      })
      .join('\n');
    return filterM3U8WithBypass(rewritten, DEFAULT_AD_FILTER_CONFIG).body;
  };

  it('gives the same filtered playlist as the server rules', () => {
    const browser = filterPlaylistInBrowser(
      playlist,
      playlistUrl,
      DEFAULT_AD_FILTER_CONFIG,
    );
    expect(browser).toBe(serverResult(playlist));
    expect(browser).not.toContain('ffzyad');
    expect(browser).toContain('https://cdn.example.com/movie/seg0.ts');
  });

  it('leaves master playlists untouched and bypasses unsafe filtering', () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n';
    expect(filterPlaylistInBrowser(master, playlistUrl)).toBe(master);

    // 全是广告域名分片：过滤会删光内容，保护逻辑放弃过滤
    const allAds = ['#EXTM3U', '#EXT-X-TARGETDURATION:60'];
    for (let i = 0; i < 10; i++) {
      allAds.push('#EXTINF:60.0,', `https://vip.ffzyad.com/${i}.ts`);
    }
    const kept = filterPlaylistInBrowser(
      allAds.join('\n'),
      playlistUrl,
      DEFAULT_AD_FILTER_CONFIG,
    );
    expect(kept).toBe(allAds.join('\n'));
  });
});

describe('preconnect', () => {
  beforeEach(() => {
    resetPreconnectedForTest();
    document.head.innerHTML = '';
    localStorage.clear();
  });
  afterEach(() => localStorage.clear());

  const links = () =>
    Array.from(document.head.querySelectorAll('link[rel="preconnect"]'));

  it('inserts one crossorigin link per origin and dedupes', () => {
    expect(preconnectUrl('https://cdn.example.com/a/1.ts')).toBe(true);
    expect(preconnectUrl('https://cdn.example.com/b/2.ts')).toBe(false);
    expect(preconnectUrl('https://seg.example.com/1.ts')).toBe(true);
    expect(links().map((l) => l.getAttribute('href'))).toEqual([
      'https://cdn.example.com',
      'https://seg.example.com',
    ]);
    expect(links()[0].hasAttribute('crossorigin')).toBe(true);
  });

  it('skips junk, same-origin and proxy-required hosts', () => {
    expect(preconnectUrl('')).toBe(false);
    expect(preconnectUrl('data:text/plain,hi')).toBe(false);
    expect(preconnectUrl(`${window.location.origin}/x.m3u8`)).toBe(false);
    markProxyRequiredHost('blocked.example.com');
    expect(preconnectUrl('https://blocked.example.com/a.m3u8')).toBe(false);
    expect(links()).toHaveLength(0);
  });

  it('unwraps the proxy url before preconnecting the manifest host', () => {
    expect(preconnectManifest(proxyUrl())).toBe(true);
    expect(links()[0].getAttribute('href')).toBe('https://cdn.example.com');
  });
});
