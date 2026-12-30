/** @jest-environment node */

jest.mock('@/lib/config', () => {
  const actual = jest.requireActual('@/lib/config');
  return {
    ...actual,
    getConfig: jest.fn(),
    getAvailableApiSites: jest.fn(),
    getUserEnabledApiKeys: jest.fn(),
  };
});

jest.mock('@/lib/admin-config-mutation', () => ({
  persistAdminConfigMutation: jest.fn(),
}));

jest.mock('@/lib/downstream', () => {
  const actual = jest.requireActual('@/lib/downstream');
  return {
    ...actual,
    searchFromApi: jest.fn(actual.searchFromApi),
  };
});

jest.mock('@/lib/playback-probe', () => {
  const actual = jest.requireActual('@/lib/playback-probe');
  return {
    ...actual,
    probePlaybackUrl: jest.fn(),
  };
});

jest.mock('@/lib/proxy-security', () => {
  const actual = jest.requireActual('@/lib/proxy-security');
  return {
    ...actual,
    fetchWithValidatedRedirects: jest.fn(actual.fetchWithValidatedRedirects),
  };
});

jest.mock('@/lib/source-pool', () => {
  const actual = jest.requireActual('@/lib/source-pool');
  return {
    ...actual,
    getUserPool: jest.fn(async () => []),
  };
});

const { createHmac } = require('node:crypto');
const { NextRequest } = require('next/server');

const {
  getConfig,
  getAvailableApiSites,
  getUserEnabledApiKeys,
} = require('@/lib/config');
const {
  persistAdminConfigMutation,
} = require('@/lib/admin-config-mutation');
const { searchFromApi } = require('@/lib/downstream');
const { probePlaybackUrl } = require('@/lib/playback-probe');
const { PublicHttpError } = require('@/lib/public-http-queue');
const { isLikelyHlsUrl } = require('@/lib/player/hls-url');
const { buildFilterProxyUrl } = require('@/lib/episode-rewriter');
const { findApiSite } = require('@/lib/search-expansion');

const {
  bridgeSettings,
  bridgeCircuitOpen,
  bridgeHealth,
  bridgeApi,
  BridgeError,
  bridgeCounters,
  currentBridgeIdentity,
} = require('@/lib/tvbox/bridge-client');
const {
  bridgeSiteKey,
  encodeBridgeVideoId,
  decodeBridgeVideoId,
  parseBridgeEpisodeReference,
  bridgeApiSites,
  getBridgeSites,
  getBridgeDetail,
  searchBridge,
  bridgeEpisodeReference,
  referenceMatchesSite,
} = require('@/lib/tvbox/source-adapters');
const {
  mediaHeaderPolicy,
  resolveBridgeEpisode,
} = require('@/lib/tvbox/playback-cache');

const { GET: resolveRouteGET } = require('@/app/api/playback/resolve/route');
const { GET: probeRouteGET } = require('@/app/api/playback/probe/route');
const { GET: episodeRouteGET } = require('@/app/api/tvbox/episode/route');
const {
  GET: bridgeAdminGET,
  POST: bridgeAdminPOST,
} = require('@/app/api/admin/tvbox/bridge/route');
const { GET: searchRouteGET } = require('@/app/api/search/route');
const { GET: searchWsRouteGET } = require('@/app/api/search/ws/route');
const { GET: detailRouteGET } = require('@/app/api/detail/route');
const { GET: m3u8FilterGET } = require('@/app/api/proxy/m3u8-filter/route');
const { GET: m3u8AssetGET } = require('@/app/api/proxy/m3u8-asset/route');
const { signM3U8ProxyRequest } = require('@/lib/m3u8-proxy');
const { db: serverDb } = require('@/lib/db');
const {
  IDENTITY_TTL_MS,
  IDENTITY_MAX_STALE_MS,
  resetBridgeIdentity,
} = require('@/lib/tvbox/bridge-client');
const { forgetBridgeSites } = require('@/lib/tvbox/source-adapters');
const {
  MEDIA_ERROR_HEADER,
  UPSTREAM_STATUS_HEADER,
} = require('@/lib/tvbox/bridge-policy');

const PASSWORD = 'test-bridge-password';
const OWNER = 'owner-user';
const CONFIG_ID = 'cfg-test';
const BRIDGE_URL = 'http://127.0.0.1:18080';
const BRIDGE_TOKEN = 'bridge-secret-token';
const DEMO_KEY = bridgeSiteKey(CONFIG_ID, 'demo');
const ADULT_KEY = bridgeSiteKey(CONFIG_ID, 'adult-demo');

let envBackup;
let fetchMock;
let db;

function makeJsonResponse(body, status = 200, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeAuthCookie(username) {
  const signature = createHmac('sha256', PASSWORD)
    .update(username)
    .digest('hex');
  return `auth=${encodeURIComponent(JSON.stringify({ username, signature, password: PASSWORD }))}`;
}

function makeReq(url, { username = OWNER, method = 'GET', body, origin } = {}) {
  const headers = new Headers();
  if (username) headers.set('cookie', makeAuthCookie(username));
  if (origin) headers.set('origin', origin);
  if (body !== undefined) headers.set('content-type', 'application/json');
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const IDENTITY = 'sha256:' + 'a'.repeat(64);

/** Warm identity cache that never goes stale, so tests control every Bridge fetch. */
function seedIdentity(value = { revision: 1, identity: IDENTITY }) {
  globalThis.decotvTvboxBridgeV2.identity = {
    at: Number.MAX_SAFE_INTEGER,
    value,
    url: BRIDGE_URL,
  };
}

function resetBridgeGlobals() {
  if (globalThis.decotvTvboxBridgeV2) {
    globalThis.decotvTvboxBridgeV2.failures = 0;
    globalThis.decotvTvboxBridgeV2.openUntil = 0;
    globalThis.decotvTvboxBridgeV2.health = undefined;
    globalThis.decotvTvboxBridgeV2.identity = undefined;
    globalThis.decotvTvboxBridgeV2.identityPending = undefined;
    globalThis.decotvTvboxBridgeV2.identityBackoff = {
      failures: 0,
      nextRetryAt: 0,
    };
  }
  if (globalThis.decotvBridgeStages) {
    globalThis.decotvBridgeStages.clear();
  }
  globalThis.decotvBridgeSiteHealth?.clear();
  globalThis.decotvBridgeVideoMeta?.clear();
  if (globalThis.decotvBridgePlaybackV2) {
    globalThis.decotvBridgePlaybackV2.entries.clear();
    globalThis.decotvBridgePlaybackV2.pending.clear();
    globalThis.decotvBridgePlaybackV2.refreshPending?.clear();
    globalThis.decotvBridgePlaybackV2.generation?.clear();
  }
}

function defaultDb(overrides = {}) {
  return {
    configRevision: 1,
    SiteConfig: {
      SiteName: 'DecoTV',
      Announcement: '',
      SearchDownstreamMaxPage: 1,
      SiteInterfaceCacheTime: 7200,
      DoubanProxyType: '',
      DoubanProxy: '',
      DoubanImageProxyType: '',
      DoubanImageProxy: '',
      DisableYellowFilter: false,
      PreferredMinHeight: 720,
    },
    UserConfig: {
      Users: [{ username: OWNER, role: 'owner' }],
      AllowRegister: false,
    },
    SourceConfig: [],
    AdFilterConfig: { enabled: true },
    TvboxBridgeConfig: {
      enabled: true,
      autoRecovery: false,
      configId: CONFIG_ID,
      revision: 1,
      identity: IDENTITY,
      updatedAt: '2026-12-13T00:00:00.000Z',
      sources: [{ id: 'demo', key: DEMO_KEY, name: 'Bridge Demo' }],
    },
    ...overrides,
  };
}

beforeEach(() => {
  envBackup = { ...process.env };
  Object.assign(process.env, {
    PASSWORD,
    USERNAME: OWNER,
    NEXT_PUBLIC_STORAGE_TYPE: 'redis',
    REDIS_URL: 'redis://127.0.0.1:6379',
    TVBOX_BRIDGE_URL: BRIDGE_URL,
    TVBOX_BRIDGE_TOKEN: BRIDGE_TOKEN,
    TVBOX_BRIDGE_CONFIG_ID: CONFIG_ID,
  });
  resetBridgeGlobals();
  seedIdentity();
  jest.clearAllMocks();

  db = defaultDb();
  getConfig.mockImplementation(async () => structuredClone(db));
  getAvailableApiSites.mockImplementation(async () => []);
  getUserEnabledApiKeys.mockImplementation(() => null);
  persistAdminConfigMutation.mockImplementation(async (next) => {
    db = { ...structuredClone(next), configRevision: (db.configRevision || 0) + 1 };
    return db;
  });
  probePlaybackUrl.mockResolvedValue({
    quality: '1080p',
    loadSpeed: '10 MB/s',
    pingTime: 20,
    hasError: false,
    status: 'ok',
    playable: true,
    testedAt: Date.now(),
    mediaType: 'hls',
  });

  fetchMock = jest.fn();
  global.fetch = fetchMock;
});

afterEach(() => {
  jest.useRealTimers();
  process.env = envBackup;
});

describe('bridge-client', () => {
  test('throws not-configured when TVBOX_BRIDGE_URL is missing, has credentials, or is non-http(s)', async () => {
    delete process.env.TVBOX_BRIDGE_URL;
    expect(bridgeSettings()).toBeNull();
    await expect(bridgeApi.sources()).rejects.toMatchObject({
      code: 'not-configured',
      stage: 'sources',
    });

    process.env.TVBOX_BRIDGE_URL = 'http://user:pass@127.0.0.1:8080';
    expect(bridgeSettings()).toBeNull();
    await expect(bridgeApi.sources()).rejects.toMatchObject({
      code: 'not-configured',
    });

    process.env.TVBOX_BRIDGE_URL = 'ftp://127.0.0.1:8080';
    expect(bridgeSettings()).toBeNull();
    await expect(bridgeApi.sources()).rejects.toMatchObject({
      code: 'not-configured',
    });
  });

  test('sends requestId, timeoutMs (minus adapter margin), configId, identity, bearer token, x-request-id, and redirect: error', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ items: [] }));
    await bridgeApi.search(
      { sourceId: 'demo', revision: 1, identity: IDENTITY, query: 'test', page: 1 },
      { timeoutMs: 4321 },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BRIDGE_URL}/v1/search`);
    expect(init.redirect).toBe('error');
    expect(init.headers.authorization).toBe(`Bearer ${BRIDGE_TOKEN}`);
    const reqId = init.headers['x-request-id'];
    expect(typeof reqId).toBe('string');
    expect(reqId.length).toBeGreaterThan(8);
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      sourceId: 'demo',
      revision: 1,
      identity: IDENTITY,
      query: 'test',
      page: 1,
      requestId: reqId,
      // The adapter gets a slightly shorter budget so it answers first.
      timeoutMs: 3821,
      configId: CONFIG_ID,
    });
  });

  test('rejects >1 MiB response with limit, invalid JSON with protocol, and reads error code/retryable on non-2xx', async () => {
    const oversized = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(oversized, { status: 200 }));
    await expect(bridgeApi.sources()).rejects.toMatchObject({
      code: 'limit',
      stage: 'sources',
    });

    fetchMock.mockResolvedValueOnce(
      new Response('{not-json', { status: 200 }),
    );
    await expect(bridgeApi.sources()).rejects.toMatchObject({
      code: 'protocol',
      stage: 'sources',
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ code: 'auth-required', retryable: true }, 403),
    );
    await expect(bridgeApi.sources()).rejects.toMatchObject({
      code: 'auth-required',
      retryable: true,
      status: 403,
    });
  });

  test('global circuit opens only on Bridge transport faults (network, 503, 429); 4xx and per-site 5xx do not; success resets', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-13T00:00:00.000Z'));
    const registry = { configId: CONFIG_ID, revision: 1, identity: IDENTITY, sources: [] };

    // 4xx does not count toward failure
    for (let i = 0; i < 4; i++) {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse({ code: 'bad-req', retryable: false }, 400),
      );
      await expect(bridgeApi.sources()).rejects.toMatchObject({
        code: 'bad-req',
      });
    }
    // A plugin site failing upstream (502/500) is a per-site fault.
    for (let i = 0; i < 4; i++) {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse({ code: 'upstream-error' }, i % 2 ? 500 : 502),
      );
      await expect(bridgeApi.sources()).rejects.toBeInstanceOf(BridgeError);
    }
    expect(bridgeCircuitOpen()).toBe(false);
    expect(bridgeCounters().upstream).toBe(4);

    // 2 transport failures then 1 success resets counter
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ code: 'busy' }, 503));
    await expect(bridgeApi.sources()).rejects.toBeInstanceOf(BridgeError);
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(bridgeApi.sources()).rejects.toMatchObject({
      code: 'network',
    });
    fetchMock.mockResolvedValueOnce(makeJsonResponse(registry));
    await bridgeApi.sources();
    expect(bridgeCircuitOpen()).toBe(false);

    // 3 consecutive transport failures open circuit for 30s
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ code: 'busy' }, 429));
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ code: 'err' }, 503));
    for (let i = 0; i < 3; i++) {
      await expect(bridgeApi.sources()).rejects.toBeInstanceOf(BridgeError);
    }
    expect(bridgeCircuitOpen()).toBe(true);
    expect(bridgeCounters().transport).toBe(5);

    const callsBefore = fetchMock.mock.calls.length;
    await expect(
      bridgeApi.search(
        { sourceId: 'demo', revision: 1, identity: IDENTITY, query: 'q', page: 1 },
        { timeoutMs: 1000 },
      ),
    ).rejects.toMatchObject({ code: 'unavailable', stage: 'search' });
    expect(fetchMock.mock.calls.length).toBe(callsBefore);

    jest.advanceTimersByTime(30_000);
    expect(bridgeCircuitOpen()).toBe(false);
  });

  test('caller abort throws signal.reason and does not count as circuit failure', async () => {
    const controller = new AbortController();
    let fetchStarted;
    const startedPromise = new Promise((r) => {
      fetchStarted = r;
    });
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          fetchStarted();
          if (init.signal.aborted) return reject(init.signal.reason);
          init.signal.addEventListener('abort', () =>
            reject(init.signal.reason),
          );
        }),
    );

    const reason = new Error('caller-cancelled');
    const before = bridgeCounters();
    const promise = bridgeApi.sources(controller.signal);
    await startedPromise;
    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);

    expect(globalThis.decotvTvboxBridgeV2.failures).toBe(0);
    expect(bridgeCircuitOpen()).toBe(false);
    expect(bridgeCounters().cancelled).toBe(before.cancelled + 1);
    expect(bridgeCounters().transport).toBe(before.transport);
  });

  test('search lane: 4 active + 32 queued then overloaded; a saturated search lane never blocks playback resolution', async () => {
    const resolvers = [];
    fetchMock.mockImplementation(
      (url, init) =>
        new Promise((resolve, reject) => {
          resolvers.push({ url, resolve });
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal.reason),
          );
        }),
    );
    const scope = { sourceId: 'demo', revision: 1, identity: IDENTITY };
    const pending = [];
    const queued = [];
    for (let i = 0; i < 36; i++) {
      const c = new AbortController();
      if (i >= 4) queued.push(c);
      pending.push(
        bridgeApi
          .search({ ...scope, query: `q${i}`, page: 1 }, { signal: c.signal, timeoutMs: 5000 })
          .catch((e) => e),
      );
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const before = bridgeCounters().overload;
    try {
      const rejected = await bridgeApi
        .search({ ...scope, query: 'extra', page: 1 }, { timeoutMs: 5000 })
        .catch((e) => e);
      expect(rejected).toBeInstanceOf(PublicHttpError);
      expect(rejected.code).toBe('overloaded');
      expect(bridgeCounters().overload).toBe(before + 1);

      // Playback has its own lane and starts immediately.
      const play = bridgeApi
        .play(
          { ...scope, videoId: 'v', lineId: 'l', episodeId: 'e', scope: 's' },
          { timeoutMs: 5000 },
        )
        .catch((e) => e);
      pending.push(play);
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(resolvers[4].url).toBe(`${BRIDGE_URL}/v1/play`);

      // Cancelling a queued search is counted as cancellation, not overload.
      queued[0].abort(new Error('cancel-queued'));
      await Promise.resolve();
      expect(bridgeCounters().overload).toBe(before + 1);
    } finally {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => makeJsonResponse({ items: [] }));
      while (resolvers.length > 0) {
        resolvers.shift().resolve(makeJsonResponse({ items: [] }));
        await new Promise((res) => setTimeout(res, 0));
      }
      await Promise.all(pending);
    }
  });

  test('bridgeHealth caches response for 30 seconds', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-13T00:00:00.000Z'));

    fetchMock.mockResolvedValue(
      makeJsonResponse({ ready: true, version: 'mock-1' }),
    );
    const first = await bridgeHealth();
    const second = await bridgeHealth();
    expect(first.ready).toBe(true);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(30_000);
    await bridgeHealth();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('source-adapters', () => {
  test('encodeBridgeVideoId and decodeBridgeVideoId round-trip and reject invalid or >512 length', () => {
    const raw = '/vod/detail/123?foo=bar';
    const encoded = encodeBridgeVideoId(raw);
    expect(encoded).toMatch(/^[\w-]+$/);
    expect(decodeBridgeVideoId(encoded)).toBe(raw);

    expect(decodeBridgeVideoId('')).toBe('');
    expect(decodeBridgeVideoId('not-b-prefixed')).toBe('');
    expect(decodeBridgeVideoId('b!invalid')).toBe('');
    const tooLong = encodeBridgeVideoId('x'.repeat(513));
    expect(decodeBridgeVideoId(tooLong)).toBe('');
  });

  test('episode references are signed, bound to site/revision/identity/video/line/episode/expiry, and tampering is rejected', () => {
    const site = bridgeApiSites(db, { revision: 1, identity: IDENTITY })[0];
    const ref = bridgeEpisodeReference(site, 'v1', 'l1', 'e1');
    expect(ref.startsWith('/api/tvbox/episode?')).toBe(true);
    const parsed = parseBridgeEpisodeReference(ref);
    expect(parsed).toMatchObject({
      ok: true,
      source: DEMO_KEY,
      videoId: 'v1',
      lineId: 'l1',
      episodeId: 'e1',
      revision: 1,
      expired: false,
    });
    expect(referenceMatchesSite(parsed, site)).toBe(true);
    // Same reference, absolute on our own origin.
    expect(
      parseBridgeEpisodeReference(`https://app.example${ref}`, 'https://app.example'),
    ).toMatchObject({ ok: true, episodeId: 'e1' });

    // Not a Bridge path at all: not ours to handle.
    expect(parseBridgeEpisodeReference('/api/other?s=x')).toBeNull();
    // Bridge path but foreign origin, unsigned (old format) or tampered: invalid, never media.
    const invalid = { ok: false, code: 'invalid-reference' };
    expect(
      parseBridgeEpisodeReference(`https://evil.example${ref}`, 'https://app.example'),
    ).toEqual(invalid);
    expect(
      parseBridgeEpisodeReference(`/api/tvbox/episode?s=${DEMO_KEY}&v=v1&l=l1&e=e1`),
    ).toEqual(invalid);
    for (const [name, value] of [
      ['s', bridgeSiteKey(CONFIG_ID, 'other')],
      ['v', 'v2'],
      ['l', 'l2'],
      ['e', 'e2'],
      ['r', '2'],
      ['i', 'f'.repeat(16)],
      ['x', String(Math.floor(Date.now() / 1000) + 10 ** 6)],
      ['g', 'A'.repeat(43)],
    ]) {
      const url = new URL(ref, 'http://x.invalid');
      url.searchParams.set(name, value);
      expect([name, parseBridgeEpisodeReference(url.pathname + url.search)]).toEqual([
        name,
        invalid,
      ]);
    }

    // Expiry is reported, not silently accepted.
    const old = bridgeEpisodeReference(site, 'v1', 'l1', 'e1', Date.now() - 13 * 3600_000);
    expect(parseBridgeEpisodeReference(old)).toMatchObject({ ok: true, expired: true });

    // A different revision or identity no longer matches the site.
    expect(
      referenceMatchesSite(parsed, { ...site, bridgeIdentity: 'sha256:' + 'b'.repeat(64) }),
    ).toBe(false);
    expect(referenceMatchesSite(parsed, { ...site, bridgeRevision: 2 })).toBe(false);
  });

  test('bridgeApiSites returns [] when undeployed, disabled, configId/identity/revision mismatch, legacy approval, unknown identity, or circuit open', () => {
    const id = { revision: 1, identity: IDENTITY };
    expect(bridgeApiSites(db, id)).toHaveLength(1);
    expect(bridgeApiSites(db, id)[0]).toMatchObject({
      bridgeIdentity: IDENTITY,
      bridgeAuto: false,
    });

    delete process.env.TVBOX_BRIDGE_URL;
    expect(bridgeApiSites(db, id)).toEqual([]);
    process.env.TVBOX_BRIDGE_URL = BRIDGE_URL;

    const variant = (patch) =>
      bridgeApiSites(
        defaultDb({ TvboxBridgeConfig: { ...db.TvboxBridgeConfig, ...patch } }),
        id,
      );
    expect(variant({ enabled: false })).toEqual([]);
    expect(variant({ configId: 'other' })).toEqual([]);
    // Approvals saved before identities existed are never used.
    expect(variant({ identity: undefined })).toEqual([]);
    // Plugin/config/registry changed: the Bridge reports another identity.
    expect(bridgeApiSites(db, { revision: 1, identity: 'sha256:' + 'b'.repeat(64) })).toEqual([]);
    expect(bridgeApiSites(db, { revision: 2, identity: IDENTITY })).toEqual([]);
    expect(bridgeApiSites(db, null)).toEqual([]);

    globalThis.decotvTvboxBridgeV2.openUntil = Date.now() + 10_000;
    expect(bridgeApiSites(db, id)).toEqual([]);
  });

  test('getBridgeSites enforces autoRecovery on playback and enabledApis per user', async () => {
    expect(await getBridgeSites(OWNER, { playback: true })).toEqual([]);
    db.TvboxBridgeConfig.autoRecovery = true;
    expect(await getBridgeSites(OWNER, { playback: true })).toHaveLength(1);

    getUserEnabledApiKeys.mockReturnValue(new Set(['other-key']));
    expect(await getBridgeSites(OWNER)).toEqual([]);
    getUserEnabledApiKeys.mockReturnValue(new Set([DEMO_KEY]));
    expect(await getBridgeSites(OWNER)).toHaveLength(1);
  });

  test('getBridgeDetail picks longest line, sorts by order, emits only signed /api/tvbox/episode refs, clears non-http(s) poster, annotates auto eligibility', async () => {
    const site = bridgeApiSites(db, { revision: 1, identity: IDENTITY })[0];
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        video: {
          videoId: 'vid-1',
          title: 'Demo Show',
          poster: 'javascript:alert(1)',
        },
        lines: [
          {
            lineId: 'short',
            episodes: [{ episodeId: 's1', title: 'S1', order: 1 }],
          },
          {
            lineId: 'long',
            episodes: [
              { episodeId: 'e2', title: '第 2 集', order: 2 },
              { episodeId: 'e1', title: '第 1 集', order: 1 },
            ],
          },
        ],
      }),
    );

    const detail = await getBridgeDetail(site, encodeBridgeVideoId('vid-1'));
    expect(detail.poster).toBe('');
    expect(detail.bridge_auto).toBe(false);
    expect(detail.episodes_titles).toEqual(['第 1 集', '第 2 集']);
    expect(detail.episodes).toHaveLength(2);
    for (const ep of detail.episodes) {
      expect(ep.startsWith('/api/tvbox/episode?')).toBe(true);
      expect(ep).not.toContain('http://');
      expect(ep).not.toContain('https://');
    }
    expect(parseBridgeEpisodeReference(detail.episodes[0])).toMatchObject({
      ok: true,
      source: DEMO_KEY,
      videoId: 'vid-1',
      lineId: 'long',
      episodeId: 'e1',
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ sourceId: 'demo', revision: 1, identity: IDENTITY });
  });

  test('17 sites can search and resolve 51 details with one slow search', async () => {
    const site = bridgeApiSites(db, { revision: 1, identity: IDENTITY })[0];
    const before = bridgeCounters().overload;
    const onLocalOverload = jest.fn();
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    const items = ['1','2','3'].map(videoId => ({ videoId, title: 'Alpha' }));
    fetchMock.mockImplementation(async (url, init) => {
      const { sourceId, videoId } = JSON.parse(init.body);
      if (url.endsWith('/search')) {
        if (sourceId === 'site0') await slow;
        return makeJsonResponse({ items });
      }
      return makeJsonResponse({
        video: {videoId, title: 'Alpha'},
        lines: [{ lineId: 'l1', episodes: [{episodeId:'e1',order:1}] }],
      });
    });
    const tasks = Array.from({length:17}, (_,i) =>
      searchBridge({...site, key: 'bridge_' + i, bridgeSourceId: 'site' + i},
        'Alpha', {skipCache:true,onLocalOverload}));
    try {
      const fast = await Promise.all(tasks.slice(1));
      expect(fast.flat()).toHaveLength(48);
    } finally {
      releaseSlow();
      await Promise.allSettled(tasks);
    }
    expect(await tasks[0]).toHaveLength(3);
    expect(onLocalOverload).not.toHaveBeenCalled();
    expect(bridgeCounters().overload).toBe(before);
  });

  test('Bridge detail queue overload is reported even when search succeeded', async () => {
    const site = bridgeApiSites(db, { revision: 1, identity: IDENTITY })[0];
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ items: [{ videoId: 'v-1', title: 'Alpha' }] }),
    );
    const detail = jest.spyOn(bridgeApi, 'detail')
      .mockRejectedValueOnce(new PublicHttpError('overloaded'));
    const onLocalOverload = jest.fn();
    try {
      expect(await searchBridge(site, 'Alpha', { skipCache: true, onLocalOverload })).toEqual([]);
      expect(onLocalOverload).toHaveBeenCalledTimes(1);
    } finally {
      detail.mockRestore();
    }
  });

  test('searchBridge fetches details for top 3 title matches, drops failed details, honors includeUnplayable, caches hits but retries timeouts', async () => {
    const site = bridgeApiSites(db, { revision: 1, identity: IDENTITY })[0];
    const items = [
      { videoId: 'v-other', title: 'Unrelated' },
      { videoId: 'v-1', title: 'Alpha One' },
      { videoId: 'v-2', title: 'Alpha Two' },
      { videoId: 'v-3', title: 'Alpha Three' },
      { videoId: 'v-4', title: 'Alpha Four' },
    ];
    fetchMock
      .mockResolvedValueOnce(makeJsonResponse({ items }))
      // Top 3 title matches: v-1, v-2, v-3 (v-2 fails)
      .mockResolvedValueOnce(
        makeJsonResponse({
          video: { videoId: 'v-1', title: 'Alpha One' },
          lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', order: 1 }] }],
        }),
      )
      .mockResolvedValueOnce(makeJsonResponse({ code: 'not-found' }, 404))
      .mockResolvedValueOnce(
        makeJsonResponse({
          video: { videoId: 'v-3', title: 'Alpha Three' },
          lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', order: 1 }] }],
        }),
      );

    const res = await searchBridge(site, 'Alpha');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(res.map((r) => r.title)).toEqual(['Alpha One', 'Alpha Three']);

    // Cache hit -> no new fetch
    const cached = await searchBridge(site, 'Alpha');
    expect(cached).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // includeUnplayable adds remaining items without episodes
    fetchMock
      .mockResolvedValueOnce(makeJsonResponse({ items }))
      .mockResolvedValueOnce(
        makeJsonResponse({
          video: { videoId: 'v-1', title: 'Alpha One' },
          lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', order: 1 }] }],
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          video: { videoId: 'v-2', title: 'Alpha Two' },
          lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', order: 1 }] }],
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          video: { videoId: 'v-3', title: 'Alpha Three' },
          lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', order: 1 }] }],
        }),
      );
    const withUnplayable = await searchBridge(site, 'Alpha', {
      includeUnplayable: true,
    });
    expect(withUnplayable).toHaveLength(5);
    expect(withUnplayable[3].episodes).toEqual([]);

    // Timeout must not write a negative cache
    jest.useFakeTimers();
    const timeoutSpy = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => {
        const c = new AbortController();
        setTimeout(
          () => c.abort(new DOMException('TimeoutError', 'TimeoutError')),
          ms,
        );
        return c.signal;
      });
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(init.signal.reason),
          );
        }),
    );
    const timeoutPromise = searchBridge(site, 'TimeoutQuery').catch((e) => e);
    await jest.advanceTimersByTimeAsync(6000);
    const err = await timeoutPromise;
    timeoutSpy.mockRestore();
    expect(err).toBeInstanceOf(BridgeError);
    expect(err.code).toBe('timeout');

    const callsAfterTimeout = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ items: [] }));
    expect(await searchBridge(site, 'TimeoutQuery')).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(callsAfterTimeout + 1);
  });

  test('searchFromApi returns [] on Bridge errors and calls onLocalOverload on overloaded', async () => {
    const site = bridgeApiSites(db, { revision: 1, identity: IDENTITY })[0];
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ code: 'err' }, 500));
    expect(await searchFromApi(site, 'any')).toEqual([]);

    // Saturate the search lane (4 active + 32 queued)
    const resolvers = [];
    fetchMock.mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve)),
    );
    const scope = { sourceId: 'demo', revision: 1, identity: IDENTITY };
    const pending = [];
    for (let i = 0; i < 36; i++) {
      pending.push(
        bridgeApi
          .search({ ...scope, query: `s${i}`, page: 1 }, { timeoutMs: 5000 })
          .catch(() => null),
      );
    }
    await Promise.resolve();

    const onLocalOverload = jest.fn();
    expect(
      await searchFromApi(site, 'overloaded-q', { onLocalOverload }),
    ).toEqual([]);
    expect(onLocalOverload).toHaveBeenCalledTimes(1);

    while (resolvers.length > 0) {
      resolvers.shift()(makeJsonResponse({ items: [] }));
      await new Promise((res) => setTimeout(res, 0));
    }
    await Promise.all(pending);
  });
});

const signedRef = (ids = ['v1', 'l1', 'e1'], at) =>
  bridgeEpisodeReference(
    bridgeApiSites(db, { revision: 1, identity: IDENTITY })[0],
    ...ids,
    at,
  );

describe('playback-cache', () => {
  const origin = 'https://app.example';
  let epRef;
  beforeEach(() => {
    epRef = signedRef();
  });

  test('discards optional HLS Origin and preserves only Referer', () => {
    expect(
      mediaHeaderPolicy(
        {
          Origin: 'https://plugin.example/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          Referer: 'https://ref.example/',
        },
        'hls',
      ),
    ).toStrictEqual({ referer: 'https://ref.example/' });
    expect(
      mediaHeaderPolicy('{"oRiGiN":"http://plugin.example:8080"}', 'hls'),
    ).toEqual({});
  });

  test.each([
    ['file', { Origin: 'https://plugin.example' }],
    ['hls', { Origin: 'null' }],
    ['hls', { Origin: 'ftp://plugin.example' }],
    ['hls', { Origin: 'https://plugin.example:99999' }],
    ['hls', { Origin: 'https://user@plugin.example' }],
    ['hls', { Origin: 'https://plugin.example/path' }],
    ['hls', { Origin: 'https://plugin.example?x=1' }],
    ['hls', { Origin: 'https://plugin.example\r\n' }],
    ['hls', { Origin: 123 }],
    ['hls', { Origin: 'https://plugin.example', Cookie: 'a=b' }],
    ['hls', { Origin: 'https://plugin.example', Authorization: 'test' }],
    ['hls', { Origin: 'https://plugin.example', 'X-Test': 'test' }],
  ])(
    'rejects unsupported Origin or accompanying headers (%#)',
    (type, headers) => {
      expect(() => mediaHeaderPolicy(headers, type)).toThrow(
        expect.objectContaining({ code: 'unsupported-headers' }),
      );
    },
  );

  test('rejects private IP, credentialed URL, unknown type, unsupported headers and file+Referer', async () => {
    // Private IP
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'http://127.0.0.1/a.m3u8' }),
    );
    expect(
      (await resolveBridgeEpisode(epRef, { username: OWNER, origin })).resolved,
    ).toBe(false);

    // Credentials
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://user:pass@cdn.example/a.m3u8',
      }),
    );
    expect(
      (await resolveBridgeEpisode(epRef, { username: OWNER, origin })).resolved,
    ).toBe(false);

    // Unknown type
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'dash', url: 'https://cdn.example/a.mpd' }),
    );
    expect(
      (await resolveBridgeEpisode(epRef, { username: OWNER, origin })).resolved,
    ).toBe(false);

    // Non-Referer header rejected
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/a.m3u8',
        headers: { Cookie: 'a=b' },
      }),
    );
    expect(
      (await resolveBridgeEpisode(epRef, { username: OWNER, origin })).resolved,
    ).toBe(false);

    // file + Referer rejected
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'file',
        url: 'https://cdn.example/a.mp4',
        headers: { Referer: 'https://ref.example/' },
      }),
    );
    expect(
      (await resolveBridgeEpisode(epRef, { username: OWNER, origin })).resolved,
    ).toBe(false);

    // A non-browser User-Agent cannot be honoured: structured refusal, not dropped
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/a.m3u8',
        headers: { 'User-Agent': 'okhttp/3.12.0' },
      }),
    );
    expect(
      await resolveBridgeEpisode(epRef, { username: OWNER, origin }),
    ).toMatchObject({ resolved: false, bridgeCode: 'unsupported-headers' });

    // Malformed JSON-string header is refused too
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/a.m3u8',
        headers: '{"Referer":',
      }),
    );
    expect(
      await resolveBridgeEpisode(epRef, { username: OWNER, origin }),
    ).toMatchObject({ resolved: false, bridgeCode: 'unsupported-headers' });

    // Browser-like User-Agent equals what the browser/proxy sends; Referer kept
    // for hls; a JSON-string header object is accepted.
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/a.m3u8',
        headers: JSON.stringify({
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          Referer: 'https://ref.example/',
        }),
      }),
    );
    const ok = await resolveBridgeEpisode(epRef, { username: OWNER, origin });
    expect(ok).toMatchObject({
      resolved: true,
      mediaType: 'hls',
      referer: 'https://ref.example/',
    });
    expect(ok.expiresAt).toBeGreaterThan(Date.now());
  });

  test('computes TTL (upstream - 30s capped at 5m, 60s unknown, rejects expired)', async () => {
    jest.useFakeTimers();
    const base = new Date('2026-12-13T00:00:00.000Z').getTime();
    jest.setSystemTime(base);

    // Expired (<= now + 30s)
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/a.m3u8',
        expiresAt: new Date(base + 20_000).toISOString(),
      }),
    );
    const expired = await resolveBridgeEpisode(epRef, {
      username: OWNER,
      origin,
    });
    expect(expired.resolved).toBe(false);
    expect(expired.error).toContain('过期');

    // Upstream 10m -> capped at 5m
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/a.m3u8',
        expiresAt: new Date(base + 10 * 60_000).toISOString(),
      }),
    );
    await resolveBridgeEpisode(epRef, { username: OWNER, origin });
    jest.advanceTimersByTime(4 * 60_000 + 59_000);
    await resolveBridgeEpisode(epRef, { username: OWNER, origin });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(2_000);
    // Unknown expiry -> 60s
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/b.m3u8' }),
    );
    await resolveBridgeEpisode(epRef, { username: OWNER, origin });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    jest.advanceTimersByTime(59_000);
    await resolveBridgeEpisode(epRef, { username: OWNER, origin });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    jest.advanceTimersByTime(2_000);
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/c.m3u8' }),
    );
    await resolveBridgeEpisode(epRef, { username: OWNER, origin });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  test('isolates cache per user, coalesces concurrent requests, supports refresh, and survives first caller abort', async () => {
    let resolveFetch;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const c1 = new AbortController();
    const p1 = resolveBridgeEpisode(epRef, {
      username: 'user-a',
      origin,
      signal: c1.signal,
    }).catch((e) => e);
    const p2 = resolveBridgeEpisode(epRef, { username: 'user-a', origin });

    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Abort first caller; second caller still gets result
    c1.abort(new Error('caller-1-aborted'));
    await expect(p1).resolves.toMatchObject({ message: 'caller-1-aborted' });

    resolveFetch(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/a.m3u8' }),
    );
    await expect(p2).resolves.toMatchObject({
      resolved: true,
      resolvedUrl: 'https://cdn.example/a.m3u8',
    });

    // User B does not hit User A's cache
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/b.m3u8' }),
    );
    const resB = await resolveBridgeEpisode(epRef, {
      username: 'user-b',
      origin,
    });
    expect(resB.resolvedUrl).toBe('https://cdn.example/b.m3u8');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstA = await p2;
    expect(firstA.mediaVersion).toBeTruthy();

    // P1-02: immediate refresh (even 100ms after mint) skips the failed version A
    // and actually calls Bridge to mint B; concurrent refreshes for A share one call.
    let resolveRefresh;
    fetchMock.mockImplementationOnce(
      () => new Promise((resolve) => (resolveRefresh = resolve)),
    );
    const r1 = resolveBridgeEpisode(epRef, {
      username: 'user-a',
      origin,
      refresh: true,
      failedVersion: firstA.mediaVersion,
    });
    const r2 = resolveBridgeEpisode(epRef, {
      username: 'user-a',
      origin,
      refresh: true,
      failedVersion: firstA.mediaVersion,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    resolveRefresh(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/a2.m3u8' }),
    );
    const res1 = await r1;
    const res2 = await r2;
    expect(res1.resolvedUrl).toBe('https://cdn.example/a2.m3u8');
    expect(res2.resolvedUrl).toBe('https://cdn.example/a2.m3u8');
    expect(res1.mediaVersion).not.toBe(firstA.mediaVersion);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Late refresh targeting already-superseded version A reuses B without calling Bridge again.
    const lateForA = await resolveBridgeEpisode(epRef, {
      username: 'user-a',
      origin,
      refresh: true,
      failedVersion: firstA.mediaVersion,
    });
    expect(lateForA.resolvedUrl).toBe('https://cdn.example/a2.m3u8');
    expect(lateForA.mediaVersion).toBe(res1.mediaVersion);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // The refreshed address replaced the old one for later plain requests
    expect(
      (await resolveBridgeEpisode(epRef, { username: 'user-a', origin }))
        .resolvedUrl,
    ).toBe('https://cdn.example/a2.m3u8');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('P1-02: failed refresh does not restore known-bad cache, and late older resolve cannot overwrite newer version', async () => {
    jest.useFakeTimers();
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/a.m3u8' }),
    );
    const first = await resolveBridgeEpisode(epRef, {
      username: OWNER,
      origin,
    });
    expect(first.resolvedUrl).toBe('https://cdn.example/a.m3u8');

    // 100ms later address A returns 403 -> forced refresh fails -> A must NOT be restored.
    jest.advanceTimersByTime(100);
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ code: 'unavailable' }, 503),
    );
    const failed = await resolveBridgeEpisode(epRef, {
      username: OWNER,
      origin,
      refresh: true,
      failedVersion: first.mediaVersion,
    });
    expect(failed.resolved).toBe(false);

    // Next plain resolve must call Bridge again, NOT serve known-bad A from cache.
    let resolveSlowOld;
    let resolveFastNew;
    fetchMock
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveSlowOld = resolve)),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveFastNew = resolve)),
      );

    const slowPlain = resolveBridgeEpisode(epRef, {
      username: OWNER,
      origin,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(typeof resolveSlowOld).toBe('function');

    const fastRefresh = resolveBridgeEpisode(epRef, {
      username: OWNER,
      origin,
      refresh: true,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(typeof resolveFastNew).toBe('function');

    // Newer refresh finishes first with B, then older slow request finishes late with stale-old.
    resolveFastNew(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/b.m3u8' }),
    );
    const resB = await fastRefresh;
    expect(resB.resolvedUrl).toBe('https://cdn.example/b.m3u8');

    resolveSlowOld(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/stale.m3u8' }),
    );
    await slowPlain;

    // Cache must still hold B, never overwritten by stale-old.
    const after = await resolveBridgeEpisode(epRef, {
      username: OWNER,
      origin,
    });
    expect(after.resolvedUrl).toBe('https://cdn.example/b.m3u8');
    expect(after.mediaVersion).toBe(resB.mediaVersion);
    jest.useRealTimers();
  });

  test('appends #.m3u8 hint when HLS URL lacks extension, preserves isLikelyHlsUrl through proxy, and hashes scope without source field', async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/stream?token=xyz',
      }),
    );
    const res = await resolveBridgeEpisode(epRef, { username: OWNER, origin });
    expect(res.resolvedUrl).toBe('https://cdn.example/stream?token=xyz#.m3u8');
    expect(isLikelyHlsUrl(res.resolvedUrl)).toBe(true);

    const proxied = buildFilterProxyUrl(
      makeReq(`${origin}/api/playback/resolve`),
      res.resolvedUrl,
      'https://ref.example/',
    );
    expect(isLikelyHlsUrl(proxied)).toBe(true);

    const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sentBody.scope).toMatch(/^[\da-f]{32}$/);
    expect(sentBody.scope).not.toContain(OWNER);
    expect(sentBody.source).toBeUndefined();
  });
});

describe('routes', () => {
  const origin = 'http://localhost:3000';
  let epRef;
  beforeEach(() => {
    epRef = signedRef();
  });

  test('/api/playback/resolve returns 502 with empty playbackUrl on failure and forces signed proxy for HLS with Referer even when AdFilter disabled', async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ code: 'auth-required' }, 403),
    );
    const failRes = await resolveRouteGET(
      makeReq(
        `${origin}/api/playback/resolve?url=${encodeURIComponent(epRef)}&source=${DEMO_KEY}`,
      ),
    );
    expect(failRes.status).toBe(502);
    expect(failRes.headers.get('cache-control')).toContain('no-store');
    expect(await failRes.json()).toMatchObject({
      playbackUrl: '',
      proxied: false,
      resolved: false,
    });

    db.AdFilterConfig = { enabled: false };
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/video.m3u8',
        headers: {
          Origin: 'https://plugin.example',
          Referer: 'https://ref.example/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        },
      }),
    );
    const okRes = await resolveRouteGET(
      makeReq(
        `${origin}/api/playback/resolve?url=${encodeURIComponent(epRef)}&source=${DEMO_KEY}`,
      ),
    );
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(JSON.stringify(body)).not.toContain('plugin.example');
    expect(body.proxied).toBe(true);
    expect(body.playbackUrl).toContain('/api/proxy/m3u8-filter?');
    expect(body.playbackUrl).toContain('sig=');
  });

  test('/api/playback/probe returns resolver failure on error; refresh=1 (manual speed test) reuses the address, mediaRefresh=1 re-resolves, auto=1 is gated', async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ code: 'auth-required' }, 403),
    );
    const failRes = await probeRouteGET(
      makeReq(
        `${origin}/api/playback/probe?url=${encodeURIComponent(epRef)}&source=${DEMO_KEY}`,
      ),
    );
    expect(await failRes.json()).toMatchObject({
      hasError: true,
      status: 'failed',
      failureKind: 'resolver',
    });

    fetchMock
      .mockResolvedValueOnce(
        makeJsonResponse({ type: 'hls', url: 'https://cdn.example/1.m3u8' }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({ type: 'hls', url: 'https://cdn.example/2.m3u8' }),
      );
    const probe = (extra = '') =>
      probeRouteGET(
        makeReq(
          `${origin}/api/playback/probe?url=${encodeURIComponent(epRef)}&source=${DEMO_KEY}${extra}`,
        ),
      );
    await probe();
    await probe('&refresh=1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const entry of globalThis.decotvBridgePlaybackV2.entries.values())
      entry.minted -= 6000;
    await probe('&mediaRefresh=1');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Automatic selection is refused while autoRecovery is off, before any Bridge call.
    const auto = await (await probe('&auto=1')).json();
    expect(auto).toMatchObject({ hasError: true, failureKind: 'resolver' });
    expect(auto.message).toContain('自动换源');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    db.TvboxBridgeConfig.autoRecovery = true;
    expect((await (await probe('&auto=1')).json()).hasError).toBe(false);

    // A reference for one source cannot be probed as another.
    const mismatch = await (
      await probeRouteGET(
        makeReq(
          `${origin}/api/playback/probe?url=${encodeURIComponent(epRef)}&source=cms-x`,
        ),
      )
    ).json();
    expect(mismatch.error || mismatch.message).toBeTruthy();
  });

  test('/api/tvbox/episode enforces auth, validates ref, returns 502 on failure, and 302 with proxy Location rules', async () => {
    const unauth = await episodeRouteGET(
      makeReq(`${origin}${epRef}`, { username: '' }),
    );
    expect(unauth.status).toBe(401);

    const badRef = await episodeRouteGET(
      makeReq(`${origin}/api/tvbox/episode?s=invalid`),
    );
    expect(badRef.status).toBe(400);

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ code: 'auth-required' }, 403),
    );
    const fail = await episodeRouteGET(makeReq(`${origin}${epRef}`));
    expect(fail.status).toBe(502);

    db.AdFilterConfig = { enabled: false };
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        type: 'hls',
        url: 'https://cdn.example/video.m3u8',
        headers: { Referer: 'https://ref.example/' },
      }),
    );
    const redirectProxied = await episodeRouteGET(makeReq(`${origin}${epRef}`));
    expect(redirectProxied.status).toBe(302);
    expect(redirectProxied.headers.get('location')).toContain(
      '/api/proxy/m3u8-filter?',
    );
  });

  test('/api/admin/tvbox/bridge checks owner, cross-origin, local mode, unconfigured, and binds approval to the reviewed configId/revision/identity', async () => {
    const adminUrl = `${origin}/api/admin/tvbox/bridge`;
    const post = (body) =>
      bridgeAdminPOST(makeReq(adminUrl, { method: 'POST', origin, body }));
    const registry = (overrides = {}) =>
      makeJsonResponse({
        configId: CONFIG_ID,
        revision: 7,
        identity: IDENTITY,
        sources: [
          {
            sourceId: 'demo',
            name: 'Demo',
            capabilities: { search: true, detail: true, play: true },
          },
          {
            sourceId: 'login-site',
            name: 'Login',
            capabilities: { search: true, detail: true, play: true },
            unavailableReason: 'need login',
          },
        ],
        ...overrides,
      });
    const reviewed = {
      action: 'approve',
      configId: CONFIG_ID,
      expectedRevision: 7,
      expectedIdentity: IDENTITY,
      adminVersion: db.TvboxBridgeConfig.updatedAt,
      enabled: true,
      autoRecovery: true,
      approved: ['demo'],
    };

    const nonOwner = await bridgeAdminGET(
      makeReq(adminUrl, { username: 'other-user' }),
    );
    expect(nonOwner.status).toBe(403);

    const crossOrigin = await bridgeAdminPOST(
      makeReq(adminUrl, {
        method: 'POST',
        origin: 'https://evil.example',
        body: reviewed,
      }),
    );
    expect(crossOrigin.status).toBe(403);

    process.env.NEXT_PUBLIC_STORAGE_TYPE = 'localstorage';
    delete process.env.REDIS_URL;
    expect((await post(reviewed)).status).toBe(403);
    process.env.NEXT_PUBLIC_STORAGE_TYPE = 'redis';
    process.env.REDIS_URL = 'redis://127.0.0.1:6379';

    delete process.env.TVBOX_BRIDGE_URL;
    expect((await post(reviewed)).status).toBe(409);
    process.env.TVBOX_BRIDGE_URL = BRIDGE_URL;

    // GET reports the reviewed registry with its identity and a stale approval.
    fetchMock
      .mockResolvedValueOnce(makeJsonResponse({ ready: true }))
      .mockResolvedValueOnce(registry());
    const status = await (await bridgeAdminGET(makeReq(adminUrl))).json();
    expect(status.remote).toMatchObject({ revision: 7, identity: IDENTITY });
    expect(status.approval).toBe('stale');
    expect(status.adminVersion).toBe(db.TvboxBridgeConfig.updatedAt);

    // Missing review binding: 409 without any Bridge call.
    const calls = fetchMock.mock.calls.length;
    expect((await post({ ...reviewed, expectedIdentity: undefined })).status).toBe(409);
    expect((await post({ ...reviewed, configId: 'other' })).status).toBe(409);
    expect(fetchMock.mock.calls.length).toBe(calls);

    // Registry changed after review (new plugin => new identity / revision): 409, nothing saved.
    fetchMock.mockResolvedValueOnce(
      registry({ identity: 'sha256:' + 'c'.repeat(64) }),
    );
    expect((await post(reviewed)).status).toBe(409);
    fetchMock.mockResolvedValueOnce(registry({ revision: 8 }));
    expect((await post(reviewed)).status).toBe(409);
    // A selected site that is not eligible now is a conflict, not silently dropped.
    fetchMock.mockResolvedValueOnce(registry());
    expect(
      (await post({ ...reviewed, approved: ['demo', 'login-site'] })).status,
    ).toBe(409);
    // A stale admin version (another owner saved meanwhile) is a conflict.
    expect(
      (await post({ ...reviewed, adminVersion: '2020-01-01T00:00:00.000Z' }))
        .status,
    ).toBe(409);
    expect(persistAdminConfigMutation).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(registry());
    const okPost = await post(reviewed);
    expect(okPost.status).toBe(200);
    const saved = (await okPost.json()).saved;
    expect(saved).toMatchObject({ revision: 7, identity: IDENTITY });
    expect(saved.sources.map((s) => s.id)).toEqual(['demo']);
    // The saved token changed; the old one can no longer be used.
    expect((await post(reviewed)).status).toBe(409);
  });

  test('restrict works with the Bridge offline or undeployed, only narrows, and stops old candidates and cached media', async () => {
    const adminUrl = `${origin}/api/admin/tvbox/bridge`;
    const post = (body) =>
      bridgeAdminPOST(makeReq(adminUrl, { method: 'POST', origin, body }));
    db.TvboxBridgeConfig.autoRecovery = true;
    db.TvboxBridgeConfig.sources.push({
      id: 'second',
      key: bridgeSiteKey(CONFIG_ID, 'second'),
      name: 'Second',
    });
    // Warm a media address for the demo site.
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/a.m3u8' }),
    );
    expect(
      (await resolveBridgeEpisode(epRef, { username: OWNER, origin })).resolved,
    ).toBe(true);
    // Bridge offline from here on.
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const calls = fetchMock.mock.calls.length;

    // Disabling auto recovery while trying to smuggle in a widening field.
    let res = await post({
      action: 'restrict',
      adminVersion: db.TvboxBridgeConfig.updatedAt,
      autoRecovery: false,
      enabled: true,
      approved: ['login-site'],
      sources: [{ id: 'evil', key: 'bridge_0000000000000000', name: 'x' }],
    });
    expect(res.status).toBe(200);
    let saved = (await res.json()).saved;
    expect(saved).toMatchObject({ enabled: true, autoRecovery: false, identity: IDENTITY });
    expect(saved.sources.map((s) => s.id)).toEqual(['demo', 'second']);

    // A restrict can never re-enable.
    db.TvboxBridgeConfig.enabled = false;
    db.TvboxBridgeConfig.autoRecovery = false;
    res = await post({
      action: 'restrict',
      adminVersion: db.TvboxBridgeConfig.updatedAt,
      enabled: true,
      autoRecovery: true,
    });
    saved = (await res.json()).saved;
    expect(saved).toMatchObject({ enabled: false, autoRecovery: false });
    db.TvboxBridgeConfig.enabled = true;

    // Revoke one site, then the old cached media address is not served.
    res = await post({
      action: 'restrict',
      adminVersion: db.TvboxBridgeConfig.updatedAt,
      revoke: ['demo'],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).saved.sources.map((s) => s.id)).toEqual(['second']);
    seedIdentity();
    const revoked = await resolveBridgeEpisode(epRef, { username: OWNER, origin });
    expect(revoked).toMatchObject({ resolved: false, bridgeCode: 'not-approved' });
    expect(globalThis.decotvBridgePlaybackV2.entries.size).toBe(0);

    // Emergency stop with TVBOX_BRIDGE_URL removed from the deployment.
    delete process.env.TVBOX_BRIDGE_URL;
    res = await post({
      action: 'restrict',
      adminVersion: db.TvboxBridgeConfig.updatedAt,
      enabled: false,
      autoRecovery: false,
      clear: true,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).saved).toMatchObject({
      enabled: false,
      autoRecovery: false,
      sources: [],
    });
    // No Bridge request was needed for any of it.
    expect(fetchMock.mock.calls.length).toBe(calls);

    // Adding approvals while offline still requires the full check.
    process.env.TVBOX_BRIDGE_URL = BRIDGE_URL;
    res = await post({
      action: 'approve',
      configId: CONFIG_ID,
      expectedRevision: 1,
      expectedIdentity: IDENTITY,
      adminVersion: db.TvboxBridgeConfig.updatedAt,
      enabled: true,
      approved: ['demo'],
    });
    expect(res.status).toBe(502);
    expect(db.TvboxBridgeConfig.sources).toEqual([]);
  });

  test('[parallel] /api/search and /api/search/ws place Bridge outside CMS top-N, gate both playback rounds on autoRecovery, and filter adult', async () => {
    process.env.TVBOX_SEARCH_MODE = 'parallel';
    const cmsSites = Array.from({ length: 10 }, (_, i) => ({
      key: `cms-${i}`,
      name: `CMS ${i}`,
      api: `https://cms${i}.example/api.php/provide/vod/`,
    }));
    getAvailableApiSites.mockResolvedValue(cmsSites);
    db.TvboxBridgeConfig.sources = [
      { id: 'demo', key: DEMO_KEY, name: 'Bridge Demo', is_adult: false },
      { id: 'adult-demo', key: ADULT_KEY, name: 'Adult Demo', is_adult: true },
    ];
    searchFromApi.mockResolvedValue([]);

    // Normal /api/search: CMS top-N + non-adult Bridge
    await searchRouteGET(makeReq(`${origin}/api/search?q=test`));
    const searchedKeys = searchFromApi.mock.calls.map((c) => c[0].key);
    expect(searchedKeys).toContain(DEMO_KEY);
    expect(searchedKeys).not.toContain(ADULT_KEY);
    expect(searchedKeys.filter((k) => k.startsWith('cms-')).length).toBe(10);

    // /api/search/ws playback=1 first round: no Bridge when autoRecovery is off
    searchFromApi.mockClear();
    const wsFirst = await searchWsRouteGET(
      makeReq(`${origin}/api/search/ws?q=test&playback=1`),
    );
    await wsFirst.text();
    expect(searchFromApi.mock.calls.map((c) => c[0].key)).not.toContain(
      DEMO_KEY,
    );

    // /api/search/ws playback=1 continuation (expand=1): only when autoRecovery=true
    searchFromApi.mockClear();
    const wsExpandOff = await searchWsRouteGET(
      makeReq(`${origin}/api/search/ws?q=test&playback=1&expand=1&offset=0`),
    );
    await wsExpandOff.text();
    expect(searchFromApi.mock.calls.map((c) => c[0].key)).not.toContain(
      DEMO_KEY,
    );

    db.TvboxBridgeConfig.autoRecovery = true;
    searchFromApi.mockClear();
    const wsExpandOn = await searchWsRouteGET(
      makeReq(`${origin}/api/search/ws?q=test&playback=1&expand=1&offset=0`),
    );
    await wsExpandOn.text();
    const contKeys = searchFromApi.mock.calls.map((c) => c[0].key);
    expect(contKeys).toContain(DEMO_KEY);
    expect(contKeys).not.toContain(ADULT_KEY);
  });

  test('[parallel] playback streams CMS before a slow Bridge, then registers it for expansion deduplication', async () => {
    process.env.TVBOX_SEARCH_MODE = 'parallel';
    db.TvboxBridgeConfig.autoRecovery = true;
    db.TvboxBridgeConfig.sources.push({
      id: 'adult-demo', key: ADULT_KEY, name: 'Adult Demo', is_adult: true,
    });
    getAvailableApiSites.mockResolvedValue([
      { key: 'cms', name: 'CMS', api: 'https://cms.example/api' },
    ]);
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    searchFromApi.mockImplementation((site) =>
      site.bridgeSourceId ? pending : Promise.resolve([]),
    );
    const response = await searchWsRouteGET(
      makeReq(origin + '/api/search/ws?q=test&playback=1&adult=1'),
    );
    const reader = response.body.getReader();
    const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
    const start = await read();
    expect(start).toMatchObject({type:'start', totalSources:1});
    const early = [await read(), await read()];
    expect(early).toContainEqual(expect.objectContaining({type:'source_result',source:'cms'}));
    const extra = early.find((event) => event.type === 'bridge_sites');
    expect(extra.totalSources).toBe(2);
    expect(extra.sites.map((site) => site.key)).toEqual([DEMO_KEY]);
    expect(searchFromApi.mock.calls.map(([site,,options]) => [site.key,options.lane]))
      .toEqual([['cms','recovery'],[DEMO_KEY,'recovery']]);
    release([{id:'v', title:'test', source:DEMO_KEY, episodes:['ep']}]);
    expect(await read()).toMatchObject({type:'source_result',source:DEMO_KEY,results:[{id:'v'}]});
    expect(await read()).toMatchObject({type:'complete',completedSources:2});
    const {PlaybackSearchBudget} = require('@/lib/player/playback-session');
    const budget = new PlaybackSearchBudget();
    budget.record(null,start.totalSources,start.sites);
    budget.record(null,extra.totalSources,extra.sites);
    searchFromApi.mockClear();
    await (await searchWsRouteGET(makeReq(origin + budget.url('test',0)))).text();
    expect(searchFromApi).not.toHaveBeenCalled();
  });

  test('[parallel] playback emits CMS during cold identity lookup and respects autoRecovery being switched off', async () => {
    process.env.TVBOX_SEARCH_MODE = 'parallel';
    db.TvboxBridgeConfig.autoRecovery = true;
    resetBridgeIdentity();
    let releaseIdentity;
    globalThis.decotvTvboxBridgeV2.identityPending = new Promise((resolve) => {
      releaseIdentity = resolve;
    });
    getAvailableApiSites.mockResolvedValue([
      { key: 'cms', name: 'CMS', api: 'https://cms.example/api' },
    ]);
    searchFromApi.mockResolvedValue([]);
    const response = await searchWsRouteGET(
      makeReq(origin + '/api/search/ws?q=test&playback=1'),
    );
    const reader = response.body.getReader();
    await reader.read(); // start
    const cms = await reader.read();
    expect(new TextDecoder().decode(cms.value)).toContain('"source":"cms"');
    db.TvboxBridgeConfig.autoRecovery = false;
    releaseIdentity({ revision: 1, identity: IDENTITY });
    const complete = await reader.read();
    expect(new TextDecoder().decode(complete.value)).toContain('"type":"complete"');
    expect(searchFromApi.mock.calls.map(([site]) => site.key)).toEqual(['cms']);
  });

  test('[parallel] streams the exact title and year before stalled details, retaining the result at the deadline', async () => {
    process.env.TVBOX_SEARCH_MODE = 'parallel';
    jest.useFakeTimers();
    const timer = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms);
      return controller.signal;
    });
    db.TvboxBridgeConfig.autoRecovery = true;
    searchFromApi.mockImplementation(jest.requireActual('@/lib/downstream').searchFromApi);
    const items = [
      { videoId: 'extra', title: 'Fixture sequel', year: '2023' },
      { videoId: 'old', title: 'Fixture', year: '2000' },
      { videoId: 'wanted', title: 'Fix-ture', year: '2023' },
    ];
    fetchMock.mockResolvedValueOnce(makeJsonResponse({items}))
      .mockResolvedValueOnce(makeJsonResponse({
        video: items[2],
        lines: [{ lineId: 'line', episodes: [{episodeId:'episode'}] }],
      }))
      .mockImplementation((_url, init) => new Promise((_,reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }));
    try {
      const {PlaybackSearchBudget} = require('@/lib/player/playback-session');
      const url = origin + new PlaybackSearchBudget().url('Fixture', undefined, '2023');
      const response = await searchWsRouteGET(makeReq(url));
      const reader = response.body.getReader();
      const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
      await jest.advanceTimersByTimeAsync(1);
      expect((await read()).type).toBe('start');
      expect((await read()).type).toBe('bridge_sites');
      expect(await read()).toMatchObject({ type: 'source_result', results: [{title:'Fix-ture'}] });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).timeoutMs).toBe(7500);
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).videoId).toBe('wanted');
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(11999);
      const complete = await read();
      expect(complete).toMatchObject({
        type: 'complete', totalResults: 1,
        bridgeDiagnostics: {timedOut: true, sites: [{source: DEMO_KEY, stats: {
          searchHits: 3, detailSucceeded: 1, partialReason: 'timeout', cacheStatus:'miss',
          searchMs: expect.any(Number), queueMs: expect.any(Number), detailMs: 12000,
        }}]},
      });
      expect(JSON.stringify(complete.bridgeDiagnostics)).not.toMatch(/fixture|episode|wanted|https?:/i);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const cached = await (await searchWsRouteGET(makeReq(url))).text();
      expect(cached).toContain('"cacheStatus":"partial-hit"');
      expect(fetchMock).toHaveBeenCalledTimes(4);
      await jest.advanceTimersByTimeAsync(15001);
      fetchMock.mockResolvedValueOnce(makeJsonResponse({items:[]}));
      await (await searchWsRouteGET(makeReq(url))).text();
      expect(fetchMock).toHaveBeenCalledTimes(5);
    } finally {
      timer.mockRestore();
    }
  });

  test('all sites get a turn before extra details, with a bounded wait for a stalled peer', async () => {
    jest.useFakeTimers();
    const {createFirstDetailGate} = require('@/lib/tvbox/playback-search');
    const gate = createFirstDetailGate(3);
    const next = jest.fn();
    gate().then(next);
    gate().then(next);
    await jest.advanceTimersByTimeAsync(20);
    expect(next).not.toHaveBeenCalled();
    await gate();
    expect(next).toHaveBeenCalledTimes(2);
    const stalled = createFirstDetailGate(2);
    stalled().then(next);
    await jest.advanceTimersByTimeAsync(749);
    expect(next).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(next).toHaveBeenCalledTimes(3);
  });

  test('three Bridge sites publish each successful detail once and reuse only the requested year', async () => {
    db.TvboxBridgeConfig.autoRecovery = true;
    for (const id of ['second', 'third']) {
      db.TvboxBridgeConfig.sources.push({id, key: bridgeSiteKey(CONFIG_ID, id), name: id});
    }
    searchFromApi.mockImplementation(jest.requireActual('@/lib/downstream').searchFromApi);
    const calls = [];
    fetchMock.mockImplementation(async (url, init) => {
      const {sourceId, videoId} = JSON.parse(init.body);
      const items = ['2000', '2023', '2024', '2025'].map(year => ({
        title: 'ThreeSites', videoId: year, year,
      }));
      if (url.endsWith('/search')) return makeJsonResponse({items});
      calls.push([sourceId, videoId]);
      return makeJsonResponse({
        video: items.find(item => item.videoId === videoId),
        lines: [{lineId:'l1', episodes:[{episodeId:'e1'}]}],
      });
    });
    const run = async year => {
      const response = await searchWsRouteGET(makeReq(
        origin + '/api/search/ws?q=ThreeSites&playback=1&year=' + year,
      ));
      return (await response.text()).trim().split('\n\n').map(row => JSON.parse(row.slice(6)));
    };
    const events = await run(2025);
    expect(calls.slice(0, 3)).toEqual(['demo','second','third'].map(id => [id,'2025']));
    expect(calls).toHaveLength(9);
    const results = events.filter(event => event.type === 'source_result');
    expect(results).toHaveLength(9);
    expect(new Set(results.map(row => row.source + row.results[0].id)).size).toBe(9);
    expect(events.at(-1)).toMatchObject({type:'complete', totalResults:9, completedSources:3});
    const cached = await run(2025);
    expect(cached.at(-1).bridgeDiagnostics.sites.map(row => row.stats.cacheStatus))
      .toEqual(['hit','hit','hit']);
    expect(calls).toHaveLength(9);
    await run(2024);
    expect(calls.slice(9, 12).map(call => call[1])).toEqual(['2024','2024','2024']);
  });

  test('distinguishes adapter overload from local queue saturation without returning upstream text', async () => {
    db.TvboxBridgeConfig.autoRecovery = true;
    searchFromApi.mockImplementation(jest.requireActual('@/lib/downstream').searchFromApi);
    fetchMock.mockResolvedValueOnce(makeJsonResponse({code:'overloaded', message:'private text'},429));
    const url = origin + '/api/search/ws?q=LimitTest&playback=1';
    const first = await (await searchWsRouteGET(makeReq(url))).text();
    expect(first).toContain('"partialReason":"adapter-overload"');
    expect(first).not.toContain('private text');
    const {PublicHttpError} = require('@/lib/public-http-queue');
    const lane = jest.spyOn(globalThis.decotvTvboxBridgeV2.lanes, 'search')
      .mockRejectedValueOnce(new PublicHttpError('overloaded'));
    try {
      const retry = await (await searchWsRouteGET(makeReq(url))).text();
      expect(retry).toContain('"partialReason":"local-overload"');
      expect(lane).toHaveBeenCalledTimes(1);
    } finally {
      lane.mockRestore();
    }
  });

  test('[parallel] playback bounds a stalled Bridge even with zero CMS sites', async () => {
    process.env.TVBOX_SEARCH_MODE = 'parallel';
    jest.useFakeTimers();
    db.TvboxBridgeConfig.autoRecovery = true;
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      return c.signal;
    });
    try {
      searchFromApi.mockImplementation(() => new Promise(() => {}));
      const response = await searchWsRouteGET(makeReq(origin + '/api/search/ws?q=test&playback=1'));
      const events = response.text();
      await jest.advanceTimersByTimeAsync(11999);
      const signal = searchFromApi.mock.calls[0][2].signal;
      expect(signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(await events).toContain('"type":"complete"');
    } finally {
      timeout.mockRestore();
    }
  });

  test('findApiSite locates approved Bridge site and /api/detail accepts b-prefixed encoded ID', async () => {
    const found = await findApiSite(DEMO_KEY, OWNER);
    expect(found).toMatchObject({ key: DEMO_KEY, bridgeSourceId: 'demo' });

    const encodedId = encodeBridgeVideoId('/vod/1.html');
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        video: { videoId: '/vod/1.html', title: 'Detail Demo' },
        lines: [
          {
            lineId: 'line-1',
            episodes: [{ episodeId: 'ep-1', title: '第 1 集', order: 1 }],
          },
        ],
      }),
    );
    const detailRes = await detailRouteGET(
      makeReq(`${origin}/api/detail?id=${encodedId}&source=${DEMO_KEY}`),
    );
    expect(detailRes.status).toBe(200);
    const body = await detailRes.json();
    expect(body.id).toBe(encodedId);
    expect(body.episodes[0]).toContain('/api/tvbox/episode?');
  });
});

describe('P1B round 2', () => {
  const origin = 'http://localhost:3000';
  const detailBody = (episodes = ['e1']) =>
    makeJsonResponse({
      video: { videoId: 'v1', title: 'Show' },
      lines: [
        {
          lineId: 'l1',
          episodes: episodes.map((id, i) => ({ episodeId: id, order: i + 1 })),
        },
      ],
    });

  test('search results carry the current automatic-recovery permission, also from the shared cache', async () => {
    const run = async () => {
      const [site] = await getBridgeSites(OWNER);
      return searchBridge(site, 'Show');
    };
    fetchMock
      .mockResolvedValueOnce(makeJsonResponse({ items: [{ videoId: 'v1', title: 'Show' }] }))
      .mockResolvedValueOnce(detailBody());
    expect((await run())[0].bridge_auto).toBe(false);
    db.TvboxBridgeConfig.autoRecovery = true;
    // Cache hit (no fetch) but annotated with the current setting.
    const calls = fetchMock.mock.calls.length;
    expect((await run())[0].bridge_auto).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  test('an identity-mismatch answer from the adapter drops the cached identity so the stale approval stops', async () => {
    const [site] = await getBridgeSites(OWNER);
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ code: 'identity-mismatch' }, 409),
    );
    await expect(searchBridge(site, 'Changed')).rejects.toMatchObject({
      code: 'identity-mismatch',
    });
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        configId: CONFIG_ID,
        revision: 1,
        identity: 'sha256:' + 'd'.repeat(64),
        sources: [],
      }),
    );
    expect(await getBridgeSites(OWNER)).toEqual([]);
    expect(await currentBridgeIdentity()).toMatchObject({
      identity: 'sha256:' + 'd'.repeat(64),
    });
  });

  test('identity reads are rate limited: warm cache serves media paths without a registry call; stale cache refreshes in the background', async () => {
    resetBridgeGlobals();
    fetchMock.mockResolvedValue(
      makeJsonResponse({ configId: CONFIG_ID, revision: 1, identity: IDENTITY, sources: [] }),
    );
    await currentBridgeIdentity();
    await currentBridgeIdentity();
    await getBridgeSites(OWNER);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    globalThis.decotvTvboxBridgeV2.identity.at -= 61_000;
    expect(await currentBridgeIdentity()).toMatchObject({ identity: IDENTITY });
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('expired but authentic references are re-verified against the current detail; stale or foreign references are refused', async () => {
    const old = signedRef(['v1', 'l1', 'e1'], Date.now() - 13 * 3600_000);
    fetchMock
      .mockResolvedValueOnce(detailBody(['e1', 'e2']))
      .mockResolvedValueOnce(
        makeJsonResponse({ type: 'hls', url: 'https://cdn.example/a.m3u8' }),
      );
    expect(
      await resolveBridgeEpisode(old, { username: OWNER, origin }),
    ).toMatchObject({ resolved: true });
    expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe('/v1/detail');

    fetchMock.mockResolvedValueOnce(detailBody(['e9']));
    expect(
      await resolveBridgeEpisode(old, { username: OWNER, origin }),
    ).toMatchObject({ resolved: false, bridgeCode: 'reference-missing' });

    // Issued for revision 1; the approval is now revision 2 (re-approved plugin).
    const ref = signedRef();
    db.TvboxBridgeConfig.revision = 2;
    seedIdentity({ revision: 2, identity: IDENTITY });
    const calls = fetchMock.mock.calls.length;
    expect(
      await resolveBridgeEpisode(ref, { username: OWNER, origin }),
    ).toMatchObject({ resolved: false, bridgeCode: 'reference-stale' });
    // The claimed source must match the reference.
    expect(
      await resolveBridgeEpisode(ref, { username: OWNER, origin, source: 'cms-1' }),
    ).toMatchObject({ resolved: false, bridgeCode: 'invalid-reference' });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  test('user scope: references are not user-bound, but resolution re-checks permissions and media addresses stay per user', async () => {
    const ref = signedRef();
    getUserEnabledApiKeys.mockImplementation((_config, user) =>
      user === 'limited' ? new Set(['cms-only']) : null,
    );
    expect(
      await resolveBridgeEpisode(ref, { username: 'limited', origin }),
    ).toMatchObject({ resolved: false, bridgeCode: 'not-approved' });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/user-a.m3u8' }),
    );
    await resolveBridgeEpisode(ref, { username: 'user-a', origin });
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/user-b.m3u8' }),
    );
    expect(
      (await resolveBridgeEpisode(ref, { username: 'user-b', origin })).resolvedUrl,
    ).toBe('https://cdn.example/user-b.m3u8');
    const scopes = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).scope);
    expect(new Set(scopes).size).toBe(2);
  });

  test('a repeatedly failing plugin site is skipped for a while without opening the global Bridge circuit', async () => {
    const [site] = await getBridgeSites(OWNER);
    for (let i = 0; i < 3; i += 1) {
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse({ code: 'upstream-error' }, 502),
      );
      await expect(searchBridge(site, `q${i}`)).rejects.toBeInstanceOf(BridgeError);
    }
    const calls = fetchMock.mock.calls.length;
    expect(await searchBridge(site, 'q-next')).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(calls);
    expect(bridgeCircuitOpen()).toBe(false);
    // Playback of that site is still attempted (the user chose it).
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ type: 'hls', url: 'https://cdn.example/a.m3u8' }),
    );
    expect(
      (await resolveBridgeEpisode(signedRef(), { username: OWNER, origin })).resolved,
    ).toBe(true);
  });

  test('[parallel] /api/search keeps a 4s Bridge hit despite a fast overloaded CMS', async () => {
    process.env.TVBOX_SEARCH_MODE = 'parallel';
    jest.useFakeTimers();
    getAvailableApiSites.mockResolvedValue([
      { key: 'cms-1', name: 'CMS 1', api: 'https://cms1.example/api.php/provide/vod/' },
    ]);
    searchFromApi.mockImplementation(async (site, query, options) => {
      if (!site.bridgeSourceId) {
        options.onLocalOverload();
        return [];
      }
      await new Promise((resolve) => setTimeout(resolve, 4000));
      options.signal.throwIfAborted();
      return [{ id: '1', title: 'test', source: site.key, episodes: ['ep1'] }];
    });
    const pending = searchRouteGET(makeReq(`${origin}/api/search?q=test`));
    await jest.advanceTimersByTimeAsync(4100);
    const body = await (await pending).json();
    expect(body.results.map((r) => r.source)).toContain(DEMO_KEY);
    expect(body.overloadSources).toEqual(['cms']);
    expect(body.bridgeTimedOut).toBeUndefined();
  });

  test('/api/search exposes simultaneous overload and Bridge timeout', async () => {
    jest.useFakeTimers();
    getAvailableApiSites.mockResolvedValue([
      { key: 'cms-1', name: 'CMS 1', api: 'https://cms1.example/api.php/provide/vod/' },
    ]);
    searchFromApi.mockImplementation(async (site, query, options) => {
      options.onLocalOverload();
      return site.bridgeSourceId ? new Promise(() => {}) : [];
    });
    const pending = searchRouteGET(makeReq(`${origin}/api/search?q=test`));
    await jest.advanceTimersByTimeAsync(5800);
    expect(await (await pending).json()).toMatchObject({
      partialReason: 'local-overload',
      overloadSources: ['bridge', 'cms'],
      bridgeTimedOut: true,
    });
  });

  test('/api/search returns CMS results within the total budget when a Bridge site hangs, and Bridge faults never remove CMS results', async () => {
    jest.useFakeTimers();
    getAvailableApiSites.mockResolvedValue([
      { key: 'cms-1', name: 'CMS 1', api: 'https://cms1.example/api.php/provide/vod/' },
    ]);
    const cmsResult = {
      id: '1', title: 'test', poster: '', episodes: ['https://cdn.example/1.m3u8'],
      episodes_titles: ['1'], source: 'cms-1', source_name: 'CMS 1', year: '2024',
    };
    searchFromApi.mockImplementation(async (site) =>
      site.bridgeSourceId ? new Promise(() => {}) : [cmsResult],
    );
    let settled = false;
    const pending = searchRouteGET(makeReq(`${origin}/api/search?q=test`)).then(
      (res) => {
        settled = true;
        return res;
      },
    );
    await jest.advanceTimersByTimeAsync(2000);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(3800);
    expect(settled).toBe(true);
    const body = await (await pending).json();
    expect(body.results.map((r) => r.source)).toEqual(['cms-1']);
    expect(body.partialReason).toBe('bridge-timeout');

    // A failing Bridge site: CMS results unchanged, no partial flag.
    searchFromApi.mockImplementation(async (site) =>
      site.bridgeSourceId ? [] : [cmsResult],
    );
    const ok = await (await searchRouteGET(makeReq(`${origin}/api/search?q=test`))).json();
    expect(ok.results.map((r) => r.source)).toEqual(['cms-1']);
    expect(ok.partialReason).toBeUndefined();
  });

  test('with the Bridge disabled or undeployed the native paths make no Bridge request', async () => {
    getAvailableApiSites.mockResolvedValue([
      { key: 'cms-1', name: 'CMS 1', api: 'https://cms1.example/api.php/provide/vod/' },
    ]);
    searchFromApi.mockResolvedValue([]);
    for (const setup of [
      () => (db.TvboxBridgeConfig.enabled = false),
      () => delete process.env.TVBOX_BRIDGE_URL,
    ]) {
      resetBridgeGlobals();
      setup();
      searchFromApi.mockClear();
      await searchRouteGET(makeReq(`${origin}/api/search?q=test`));
      expect(searchFromApi.mock.calls.map((c) => c[0].key)).toEqual(['cms-1']);
      expect(await findApiSite(DEMO_KEY, OWNER)).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });
});

describe('extensionless HLS and relative segments', () => {
  const { getBaseUrl, resolveUrl } = require('@/lib/m3u8-url');
  test.each([
    'https://cdn.example/vod/play?token=abc#.m3u8',
    'https://cdn.example/vod/abc/index.m3u8?sig=1',
    'https://cdn.example/vod/abc/',
    'https://cdn.example/play.php?id=1',
  ])('proxy base resolves segments exactly like the browser for %s', (manifest) => {
    for (const segment of ['seg-1.ts', '../up/seg-2.ts', '/root/seg-3.ts', 'sub/seg-4.ts?k=1'])
      expect(resolveUrl(getBaseUrl(manifest), segment)).toBe(
        new URL(segment, manifest).href,
      );
  });
});

describe('P1-03 HLS proxy error classification and probe-phase refresh', () => {
  const origin = 'http://localhost:3000';
  const { fetchWithValidatedRedirects } = require('@/lib/proxy-security');

  test('m3u8-filter and m3u8-asset classify upstream 403/410 vs 502 vs proxy invalid signature', async () => {
    const targetUrl = 'https://203.0.113.10/live/index.m3u8';
    const sig = signM3U8ProxyRequest(targetUrl, 'https://ref.example/');
    const spy = fetchWithValidatedRedirects;

    // Invalid DecoTV proxy signature -> 403 with proxy-invalid-signature (never upstream-auth-refused)
    const badSigFilter = await m3u8FilterGET(
      new Request(
        `${origin}/api/proxy/m3u8-filter?url=${encodeURIComponent(targetUrl)}&sig=bad`,
      ),
    );
    expect(badSigFilter.status).toBe(403);
    expect(badSigFilter.headers.get(MEDIA_ERROR_HEADER)).toBe(
      'proxy-invalid-signature',
    );
    expect(badSigFilter.headers.get(UPSTREAM_STATUS_HEADER)).toBeNull();

    const badSigAsset = await m3u8AssetGET(
      new Request(
        `${origin}/api/proxy/m3u8-asset?url=${encodeURIComponent(targetUrl)}&sig=bad`,
      ),
    );
    expect(badSigAsset.status).toBe(403);
    expect(badSigAsset.headers.get(MEDIA_ERROR_HEADER)).toBe(
      'proxy-invalid-signature',
    );

    // Upstream 403 on playlist -> 403 + upstream-auth-refused
    spy.mockResolvedValue(new Response('denied', { status: 403 }));
    const refusedFilter = await m3u8FilterGET(
      new Request(
        `${origin}/api/proxy/m3u8-filter?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent('https://ref.example/')}&sig=${sig}`,
      ),
    );
    expect(refusedFilter.status).toBe(403);
    expect(refusedFilter.headers.get(MEDIA_ERROR_HEADER)).toBe(
      'upstream-auth-refused',
    );
    expect(refusedFilter.headers.get(UPSTREAM_STATUS_HEADER)).toBe('403');

    // Upstream 410 on playlist -> 410 + upstream-media-expired
    spy.mockResolvedValue(new Response('gone', { status: 410 }));
    const goneFilter = await m3u8FilterGET(
      new Request(
        `${origin}/api/proxy/m3u8-filter?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent('https://ref.example/')}&sig=${sig}`,
      ),
    );
    expect(goneFilter.status).toBe(410);
    expect(goneFilter.headers.get(MEDIA_ERROR_HEADER)).toBe(
      'upstream-media-expired',
    );
    expect(goneFilter.headers.get(UPSTREAM_STATUS_HEADER)).toBe('410');

    // Upstream 502 on playlist -> 502 + upstream-server-error (NOT refreshable)
    spy.mockResolvedValue(new Response('bad gateway', { status: 502 }));
    const gwFilter = await m3u8FilterGET(
      new Request(
        `${origin}/api/proxy/m3u8-filter?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent('https://ref.example/')}&sig=${sig}`,
      ),
    );
    expect(gwFilter.status).toBe(502);
    expect(gwFilter.headers.get(MEDIA_ERROR_HEADER)).toBe(
      'upstream-server-error',
    );

    // Upstream 403 on asset/segment -> 403 + upstream-auth-refused
    spy.mockResolvedValue(new Response('denied', { status: 403 }));
    const refusedAsset = await m3u8AssetGET(
      new Request(
        `${origin}/api/proxy/m3u8-asset?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent('https://ref.example/')}&sig=${sig}`,
      ),
    );
    expect(refusedAsset.status).toBe(403);
    expect(refusedAsset.headers.get(MEDIA_ERROR_HEADER)).toBe(
      'upstream-auth-refused',
    );
    spy.mockReset();
  });

  test('/api/playback/probe refreshes once when probing a cached Bridge URL hits upstream 403, and does NOT refresh on 502 or proxy-invalid-signature', async () => {
    const epRef = signedRef();
    fetchMock
      .mockResolvedValueOnce(
        makeJsonResponse({ type: 'hls', url: 'https://cdn.example/old.m3u8' }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({ type: 'hls', url: 'https://cdn.example/fresh.m3u8' }),
      );
    probePlaybackUrl
      .mockResolvedValueOnce({
        status: 'failed',
        hasError: true,
        failureKind: 'manifest',
        httpStatus: 403,
        mediaErrorKind: 'upstream-auth-refused',
        quality: '未知',
        loadSpeed: '未知',
        pingTime: 10,
        testedAt: Date.now(),
      })
      .mockResolvedValueOnce({
        status: 'ok',
        hasError: false,
        playable: true,
        quality: '1080p',
        loadSpeed: '2.00 MB/s',
        pingTime: 15,
        testedAt: Date.now(),
        resolvedUrl: 'https://cdn.example/fresh.m3u8',
      });

    const res = await probeRouteGET(
      makeReq(
        `${origin}/api/playback/probe?url=${encodeURIComponent(epRef)}&source=${DEMO_KEY}`,
      ),
    );
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.playbackUrl).toContain('fresh.m3u8');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // proxy-invalid-signature or 502 must NOT trigger a Bridge refresh
    probePlaybackUrl.mockResolvedValueOnce({
      status: 'failed',
      hasError: true,
      failureKind: 'manifest',
      httpStatus: 403,
      mediaErrorKind: 'proxy-invalid-signature',
      quality: '未知',
      loadSpeed: '未知',
      pingTime: 10,
      testedAt: Date.now(),
    });
    const res2 = await probeRouteGET(
      makeReq(
        `${origin}/api/playback/probe?url=${encodeURIComponent(epRef)}&source=${DEMO_KEY}&refresh=1`,
      ),
    );
    expect((await res2.json()).status).toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('P1-06 Bridge missing-title detail metadata recovery', () => {
  const origin = 'http://localhost:3000';
  const vid = '/play/ch0o4jgup';
  const encodedId = encodeBridgeVideoId(vid);

  test('recovers missing vod_name from identity-bound cache after search, and isolates across sites & identity upgrades', async () => {
    const siteA = bridgeApiSites(db, { revision: 1, identity: IDENTITY })[0];
    // Search populates identity-bound metadata cache
    fetchMock
      .mockResolvedValueOnce(
        makeJsonResponse({
          items: [{ videoId: vid, title: '漫长的季节', year: '2023' }],
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          video: { videoId: vid, title: '' },
          lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', title: '第1集', order: 1 }] }],
        }),
      );
    const results = await searchBridge(siteA, '漫长的季节');
    expect(results).toHaveLength(1);
    expect(results[0].title).toBe('漫长的季节');

    // Same site + same identity detail with missing title succeeds from cache
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        video: { videoId: vid, title: '' },
        lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', title: '第1集', order: 1 }] }],
      }),
    );
    const detail = await getBridgeDetail(siteA, encodedId);
    expect(detail.title).toBe('漫长的季节');

    // Different site with same videoId must NOT reuse siteA's metadata
    const siteB = { ...siteA, key: bridgeSiteKey(CONFIG_ID, 'other'), bridgeSourceId: 'other' };
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        video: { videoId: vid, title: '' },
        lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', title: '第1集', order: 1 }] }],
      }),
    );
    await expect(getBridgeDetail(siteB, encodedId)).rejects.toMatchObject({
      code: 'metadata-unavailable',
    });

    // Upgraded plugin identity must NOT reuse old identity's metadata
    const upgradedSiteA = { ...siteA, bridgeIdentity: 'sha256:' + 'b'.repeat(64) };
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        video: { videoId: vid, title: '' },
        lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', title: '第1集', order: 1 }] }],
      }),
    );
    await expect(getBridgeDetail(upgradedSiteA, encodedId)).rejects.toMatchObject({
      code: 'metadata-unavailable',
    });
  });

  test('cold-start history resume & favorite open recover missing title via bounded exact-videoId verification; rejects mismatched video', async () => {
    const getPlayRecordSpy = jest.spyOn(serverDb, 'getPlayRecord');
    const getFavoriteSpy = jest.spyOn(serverDb, 'getFavorite');
    try {
      // Simulate container restart / cache eviction
      forgetBridgeSites(new Set());
      getPlayRecordSpy.mockResolvedValueOnce({
        title: '漫长的季节',
        source_name: 'Bridge Demo',
        cover: '',
        year: '2023',
        index: 2,
        total_episodes: 12,
        play_time: 120,
        total_time: 2400,
        save_time: Date.now(),
      });
      getFavoriteSpy.mockResolvedValueOnce(null);

      // Detail returns empty title; bounded verification search returns exact videoId
      fetchMock
        .mockResolvedValueOnce(
          makeJsonResponse({
            video: { videoId: vid, title: '' },
            lines: [
              {
                lineId: 'l1',
                episodes: [
                  { episodeId: 'e1', title: '第1集', order: 1 },
                  { episodeId: 'e2', title: '第2集', order: 2 },
                ],
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          makeJsonResponse({
            items: [{ videoId: vid, title: '漫长的季节', year: '2023' }],
          }),
        );

      const res = await detailRouteGET(
        makeReq(`${origin}/api/detail?source=${DEMO_KEY}&id=${encodedId}`),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.title).toBe('漫长的季节');
      expect(body.episodes).toHaveLength(2);

      // Favorite direct open after eviction
      forgetBridgeSites(new Set());
      getPlayRecordSpy.mockResolvedValueOnce(null);
      getFavoriteSpy.mockResolvedValueOnce({
        title: '漫长的季节',
        source_name: 'Bridge Demo',
        cover: '',
        year: '2023',
        total_episodes: 12,
        save_time: Date.now(),
      });
      fetchMock
        .mockResolvedValueOnce(
          makeJsonResponse({
            video: { videoId: vid, title: '' },
            lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', title: '第1集', order: 1 }] }],
          }),
        )
        .mockResolvedValueOnce(
          makeJsonResponse({
            items: [{ videoId: vid, title: '漫长的季节', year: '2023' }],
          }),
        );
      const favRes = await detailRouteGET(
        makeReq(`${origin}/api/detail?source=${DEMO_KEY}&id=${encodedId}`),
      );
      expect(favRes.status).toBe(200);
      expect((await favRes.json()).title).toBe('漫长的季节');

      // Wrong videoId returned by verification search -> 422 metadata-mismatch (never associate wrong movie)
      forgetBridgeSites(new Set());
      getPlayRecordSpy.mockResolvedValueOnce({
        title: '漫长的季节',
        source_name: 'Bridge Demo',
        cover: '',
        year: '2023',
        index: 1,
        total_episodes: 12,
        play_time: 10,
        total_time: 2400,
        save_time: Date.now(),
      });
      getFavoriteSpy.mockResolvedValueOnce(null);
      fetchMock
        .mockResolvedValueOnce(
          makeJsonResponse({
            video: { videoId: vid, title: '' },
            lines: [{ lineId: 'l1', episodes: [{ episodeId: 'e1', title: '第1集', order: 1 }] }],
          }),
        )
        .mockResolvedValueOnce(
          makeJsonResponse({
            items: [{ videoId: '/play/different-video', title: '漫长的季节', year: '2023' }],
          }),
        );
      const mismatchRes = await detailRouteGET(
        makeReq(`${origin}/api/detail?source=${DEMO_KEY}&id=${encodedId}`),
      );
      expect(mismatchRes.status).toBe(422);
      expect((await mismatchRes.json()).code).toBe('metadata-mismatch');
    } finally {
      getPlayRecordSpy.mockRestore();
      getFavoriteSpy.mockRestore();
    }
  });
});

describe('P2-01 parallel CMS search & P2-02 identity failure backoff and staleness', () => {
  const origin = 'http://localhost:3000';

  test('[parallel] P2-01: CMS search starts immediately without waiting for cold-start Bridge identity', async () => {
    process.env.TVBOX_SEARCH_MODE = 'parallel';
    jest.useFakeTimers();
    resetBridgeIdentity();
    getAvailableApiSites.mockResolvedValue([
      { key: 'cms-1', name: 'CMS 1', api: 'https://cms1.example/api.php/provide/vod/' },
    ]);
    let cmsStarted = false;
    searchFromApi.mockImplementation(async (site) => {
      if (!site.bridgeSourceId) {
        cmsStarted = true;
        return [
          {
            id: '1',
            title: 'test',
            poster: '',
            episodes: ['https://cdn.example/1.m3u8'],
            episodes_titles: ['1'],
            source: 'cms-1',
            source_name: 'CMS 1',
            year: '2024',
          },
        ];
      }
      return [];
    });
    // Bridge /v1/sources hangs during cold start (resolved after test ends so lane releases)
    let releaseBridge;
    fetchMock.mockImplementation(
      () => new Promise((resolve) => (releaseBridge = resolve)),
    );

    const pending = searchRouteGET(makeReq(`${origin}/api/search?q=test`));
    // CMS search must have started immediately on the first tick, NOT blocked on Bridge identity!
    await jest.advanceTimersByTimeAsync(10);
    expect(cmsStarted).toBe(true);

    // Finishes within the 6s total budget with CMS results intact
    await jest.advanceTimersByTimeAsync(5800);
    const body = await (await pending).json();
    expect(body.results.map((r) => r.source)).toEqual(['cms-1']);
    expect(body.partialReason).toBe('bridge-timeout');
    releaseBridge?.(makeJsonResponse({ error: 'late' }, 503));
    await jest.advanceTimersByTimeAsync(0);
    jest.useRealTimers();
  });

  test('P2-02: currentBridgeIdentity backs off on failure, fails closed past IDENTITY_MAX_STALE_MS, and recovers when Bridge returns', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    resetBridgeGlobals();
    const base = new Date('2026-12-13T01:00:00.000Z').getTime();
    jest.setSystemTime(base);

    // Initial failure triggers backoff (5s) -> immediate retries do NOT hammer remote
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await currentBridgeIdentity()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await currentBridgeIdentity()).toBeNull();
    expect(await currentBridgeIdentity()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After 5s backoff expires, retries once and succeeds when Bridge recovers
    jest.advanceTimersByTime(5001);
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        configId: CONFIG_ID,
        revision: 1,
        identity: IDENTITY,
        pluginVerified: true,
        sources: [],
      }),
    );
    expect(await currentBridgeIdentity()).toEqual({
      revision: 1,
      identity: IDENTITY,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Past IDENTITY_MAX_STALE_MS while remote is offline -> conservatively fails closed (null)
    jest.advanceTimersByTime(IDENTITY_MAX_STALE_MS + 1000);
    fetchMock.mockRejectedValueOnce(new Error('offline-again'));
    expect(await currentBridgeIdentity()).toBeNull();
    expect(IDENTITY_TTL_MS).toBeLessThan(IDENTITY_MAX_STALE_MS);
    jest.useRealTimers();
  });

  test('P1-05: fetchBridgeRegistry rejects adapter reporting pluginVerified: false', async () => {
    resetBridgeIdentity();
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        configId: CONFIG_ID,
        revision: 1,
        identity: IDENTITY,
        pluginVerified: false,
        sources: [],
      }),
    );
    expect(await currentBridgeIdentity()).toBeNull();
  });
});

describe('TVBox first on Bridge deployments', () => {
  const origin = 'http://localhost:3000';
  const cms = Array.from({ length: 8 }, (_, i) => ({
    key: 'cms-' + i, name: 'CMS ' + i, api: 'https://cms' + i + '.example/vod/',
    lastHeartbeatStatus: 'valid', lastHeartbeatLatencyMs: 100 - i,
  }));
  const expected = ['cms-7', 'cms-6', 'cms-5', 'cms-4', 'cms-3'];
  const hit = (site, extra = {}) => ({
    id: '1', source: site.key, source_name: site.name, title: 'Fixture', year: '2024',
    episodes: ['https://example.test/1.m3u8'], episodes_titles: ['正片'], ...extra,
  });
  const keys = () => searchFromApi.mock.calls.map(([site]) => site.key);
  const search = async (type, args = '') => {
    const url = origin + '/api/search' + (type === 'stream' ? '/ws' : '') + '?q=Fixture' + args;
    const response = await (type === 'stream' ? searchWsRouteGET : searchRouteGET)(makeReq(url));
    expect(response.status).toBe(200);
    if (type !== 'stream') return response.json();
    const events = (await response.text()).trim().split('\n\n').map((line) => JSON.parse(line.slice(6)));
    expect(events.at(-1).type).toBe('complete');
    return { ...events.at(-1), events, results: events.flatMap((e) => e.results || []) };
  };
  beforeEach(() => {
    delete process.env.TVBOX_SEARCH_MODE;
    db.TvboxBridgeConfig.autoRecovery = true;
    getAvailableApiSites.mockResolvedValue([
      { ...cms[7], key: 'adult', is_adult: true, lastHeartbeatLatencyMs: 1 },
      ...cms, { ...cms[7], key: 'zz-alias', api: cms[7].api.slice(0, -1).replace('https:', 'http:') },
    ]);
    searchFromApi.mockImplementation(async (site) => [hit(site)]);
  });

  test.each(['json', 'stream'])('%s never even enumerates CMS when TVBox finds a usable match', async (type) => {
    const result = await search(type);
    expect(result.results.map((item) => item.source)).toEqual([DEMO_KEY]);
    expect(result.expansion).toEqual({ sources: 0, suggested: false });
    expect(keys()).toEqual([DEMO_KEY]);
    expect(getAvailableApiSites).not.toHaveBeenCalled();
    await search(type, '&expand=1');
    expect(keys()).toEqual([DEMO_KEY]);
  });

  test.each(['json', 'stream'])('%s waits for delayed TVBox before starting five ranked, distinct eligible CMS', async (type) => {
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    searchFromApi.mockImplementation(async (site) => {
      if (site.bridgeSourceId) return waiting;
      return [hit(site)];
    });
    const pending = search(type);
    await new Promise((resolve) => setImmediate(resolve));
    expect(keys()).toEqual([DEMO_KEY]);
    release([]);
    const response = await pending;
    expect(keys()).toEqual([DEMO_KEY, ...expected]);
    expect(response.results).toHaveLength(5);
    if (type === 'stream') {
      expect(response.events.find((e) => e.type === 'fallback_sites')).toMatchObject({ totalSources: 6 });
    }
  });

  test.each([
    ['unrelated', { title: 'Wrong' }, ''],
    ['different year', { year: '1999' }, '&year=2024&stype=movie'],
    ['non-exact sequel', { title: 'Fixture II' }, '&exact=1'],
    ['wrong type', {}, '&stype=tv'],
    ['adult category', { type_name: '伦理片' }, ''],
    ['no episodes', { episodes: [] }, ''],
    ['blank episode', { episodes: ['  '] }, ''],
    ['filtered quality', { remarks: '480p', quality_tag: '480p' }, '&minResolution=1080&strict=1'],
  ])('both routes treat %s as a miss', async (_, extra, args) => {
    searchFromApi.mockImplementation(async (site) => site.bridgeSourceId ? [hit(site, extra)] : []);
    for (const type of ['json', 'stream']) {
      searchFromApi.mockClear();
      await search(type, args);
      expect(keys()).toEqual([DEMO_KEY, ...expected]);
    }
  });

  test('disabled, revoked, manual-only and unavailable TVBox never bypass the user CMS allowance', async () => {
    getAvailableApiSites.mockResolvedValue(cms.slice(0, 2));
    getUserEnabledApiKeys.mockImplementation(() => new Set(['cms-0', 'cms-1']));
    await search('stream');
    expect(keys()).toEqual(['cms-1', 'cms-0']);
    getUserEnabledApiKeys.mockImplementation(() => null);
    db.TvboxBridgeConfig.autoRecovery = false;
    searchFromApi.mockClear();
    await search('stream', '&playback=1');
    expect(keys()).toEqual(['cms-1', 'cms-0']);
    searchFromApi.mockClear();
    await search('json');
    expect(keys()).toEqual([DEMO_KEY]);
    db.TvboxBridgeConfig.enabled = false;
    searchFromApi.mockClear();
    await search('json');
    expect(keys()).toEqual(['cms-1', 'cms-0']);
  });

  test('manual sources are permission-filtered, lazy and cannot suppress or start a CMS lookup', async () => {
    process.env.LEGADO_BRIDGE_URL = 'http://localhost:54321';
    process.env.LEGADO_BRIDGE_TOKEN = 'X'.repeat(40);
    const key = bridgeSiteKey('legado-v1', 'reader');
    db.LegadoSources = [
      { id: 'reader', name: 'Reader', identity: 'test' },
      { id: 'hidden', name: 'Hidden', identity: 'other' },
    ];
    getUserEnabledApiKeys.mockReturnValue(new Set([key, DEMO_KEY]));
    expect((await search('stream', '&playback=1&phase=primary')).expansion.sources).toBe(1);
    expect(keys()).toEqual([DEMO_KEY]);
    searchFromApi.mockClear();
    await search('stream', '&expand=1');
    expect(keys()).toEqual([key]);
    expect(searchFromApi.mock.calls[0][0].bridgeAuto).toBe(false);
    expect(getAvailableApiSites).not.toHaveBeenCalled();
    searchFromApi.mockClear();
    getUserEnabledApiKeys.mockReturnValue(new Set([DEMO_KEY]));
    expect((await search('json')).expansion.sources).toBe(0);
    await search('json', '&expand=1');
    expect(keys()).toEqual([DEMO_KEY]);
  });

  test('fills a vacancy from a validated pool only when the viewer is allowed to use it', async () => {
    const { cmsStandbys } = require('@/lib/tvbox/search-policy');
    const formal = cms.slice(0, 5);
    formal[4] = { ...formal[4], lastHeartbeatStatus: 'invalid' };
    const pool = {
      ...cms[7], playbackStatus: 'passed', lastPlaybackAt: new Date().toISOString(),
      consecutiveValid: 4, origin: 'sub', disabled: false,
    };
    db.SourcePool = [
      { ...pool, key: 'disabled', disabled: true },
      { ...pool, key: 'unvalidated', playbackStatus: 'failed' },
      { ...pool, key: 'adult', is_adult: true },
      pool,
    ];
    expect((await cmsStandbys(OWNER, formal)).map((site) => site.key)).toEqual([
      'cms-3', 'cms-2', 'cms-1', 'cms-0', 'cms-7',
    ]);
    getUserEnabledApiKeys.mockReturnValue(new Set(['cms-0']));
    expect(await cmsStandbys(OWNER, [cms[0]])).toHaveLength(1);
  });

  test('temporary runtime hints cannot swap the five configured standbys between requests', async () => {
    const { cmsStandbys } = require('@/lib/tvbox/search-policy');
    const warm = cms.map((site, i) => ({ ...site, cooling: i >= 5, observedHeight: i < 3 ? 1080 : 0 }));
    expect((await cmsStandbys(OWNER, warm.reverse())).map((site) => site.key)).toEqual(expected);
    const ties = cms.map((site) => ({ ...site, lastHeartbeatLatencyMs: 0 }));
    expect(await cmsStandbys(OWNER, [...ties].reverse())).toEqual(await cmsStandbys(OWNER, ties));
  });

  test('only a dedicated player fallback requests CMS and seen sites never promote a sixth', async () => {
    searchFromApi.mockResolvedValue([]);
    await search('stream', '&playback=1&phase=primary');
    await search('json', '&playback=1&phase=primary');
    await search('stream', '&playback=1&expand=1');
    expect(keys()).toEqual([DEMO_KEY, DEMO_KEY]);
    const result = await search('stream', '&playback=1&expand=1&phase=fallback&seenSite=cms-7');
    expect(result.events[0].totalSources).toBe(4);
    expect(keys().slice(2)).toEqual(expected.slice(1));
    searchFromApi.mockClear();
    await search('stream', '&playback=1&expand=1&phase=fallback&offset=5');
    expect(keys()).toEqual([]);
  });

  test('a stalled identity/search is bounded and cannot consume the entire playback budget', async () => {
    jest.useFakeTimers();
    const timer = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    try {
      searchFromApi.mockImplementation(async (site) => site.bridgeSourceId ? new Promise(() => {}) : [hit(site)]);
      const request = search('stream', '&playback=1');
      await jest.advanceTimersByTimeAsync(5999);
      expect(keys()).toEqual([DEMO_KEY]);
      await jest.advanceTimersByTimeAsync(1);
      expect((await request).bridgeDiagnostics.timedOut).toBe(true);
      expect(keys()).toEqual([DEMO_KEY, ...expected]);
    } finally {
      timer.mockRestore();
    }
  });

  test.each(['json', 'stream'])('%s preserves the first TVBox detail if a second detail hangs', async (type) => {
    jest.useFakeTimers();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms);
      return controller.signal;
    });
    try {
      const items = [
        { videoId: 'wanted-' + type, title: 'Fixture', year: '2024' },
        { videoId: 'extra-' + type, title: 'Fixture sequel', year: '2025' },
      ];
      const realSearch = jest.requireActual('@/lib/downstream').searchFromApi;
      searchFromApi.mockImplementation((site, query, options) =>
        realSearch(site, query, { ...options, skipCache: true }));
      fetchMock.mockResolvedValueOnce(makeJsonResponse({ items }))
        .mockResolvedValueOnce(makeJsonResponse({
          video: items[0],
          lines: [{ lineId: 'line', episodes: [{ episodeId: 'episode' }] }],
        }))
        .mockImplementation((_, init) => new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        }));
      const request = search(type, '&year=2024');
      await jest.advanceTimersByTimeAsync(6010);
      const result = await request;
      expect(result.results.map((row) => row.source)).toEqual([DEMO_KEY]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(keys()).toEqual([DEMO_KEY]);
      expect(getAvailableApiSites).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  test.each(['json', 'stream'])('%s does not duplicate an early result in the final batch', async (type) => {
    searchFromApi.mockImplementation(async (site, query, options) => {
      const first = hit(site);
      await options.onBridgeDetail(first);
      return [first, hit(site, { id: '2' })];
    });
    expect((await search(type)).results.map((row) => row.id)).toEqual(['1','2']);
    expect(keys()).toEqual([DEMO_KEY]);
  });

  test('cancelling an unfinished primary search never starts CMS', async () => {
    searchFromApi.mockImplementation(() => new Promise(() => {}));
    const response = await searchWsRouteGET(makeReq(origin + '/api/search/ws?q=Fixture'));
    const reader = response.body.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setImmediate(resolve));
    expect(keys()).toEqual([DEMO_KEY]);
    expect(searchFromApi.mock.calls[0][2].signal.aborted).toBe(true);
  });

  test('OrionTV receives the same five CMS resources', async () => {
    const { GET } = require('@/app/api/search/resources/route');
    const response = await GET(makeReq(origin + '/api/search/resources'));
    expect((await response.json()).map((site) => site.key)).toEqual(expected);
  });
});

describe('isolated, pinned TVBox series supplement', () => {
  const { supplementSettings } = require('@/lib/tvbox/bridge-client');
  const extraUrl = 'http://series.test:8080';
  const token = 'only-used-by-the-series-service-00001';
  const configId = 'secondary-1';
  const identity = 'sha256:' + 'b'.repeat(64);
  const key = bridgeSiteKey(configId, 'demo');
  const site = {
    sourceId: 'demo',
    name: 'Series',
    capabilities: { search: true, detail: true, play: true },
  };
  const entry = (overrides = {}) =>
    makeJsonResponse({
      configId,
      revision: 3,
      identity,
      pluginVerified: true,
      sources: [site],
      managed: { active: false, enabled: false },
      ...overrides,
    });
  const scope = {
    provider: 'supplement',
    revision: 3,
    identity,
    sourceId: 'demo',
  };
  const origin = 'http://localhost:3000';
  const listing = (s) => ({
    title: 'Fixture',
    id: '1',
    year: '2024',
    source: s.key,
    source_name: s.name,
    episodes: ['first', 'second'],
    episodes_titles: ['1', '2'],
  });
  const keys = () => searchFromApi.mock.calls.map(([s]) => s.key);
  const search = async (kind, flags = '') => {
    const ws = kind === 'stream';
    const url =
      origin + '/api/search' + (ws ? '/ws' : '') + '?q=Fixture' + flags;
    const res = await (ws ? searchWsRouteGET : searchRouteGET)(makeReq(url));
    expect(res.status).toBe(200);
    if (!ws) return res.json();
    const events = (await res.text())
      .trim()
      .split('\n\n')
      .map((s) => JSON.parse(s.slice(6)));
    expect(events.at(-1).type).toBe('complete');
    return { events, results: events.flatMap((e) => e.results || []) };
  };
  beforeEach(() => {
    delete process.env.TVBOX_SEARCH_MODE;
    Object.assign(process.env, {
      TVBOX_SUPPLEMENT_URL: extraUrl,
      TVBOX_SUPPLEMENT_TOKEN: token,
      TVBOX_SUPPLEMENT_CONFIG_ID: configId,
      TVBOX_SUPPLEMENT_IDENTITY: identity,
      TVBOX_SUPPLEMENT_SOURCE_ID: site.sourceId,
      TVBOX_SUPPLEMENT_REVISION: '3',
    });
    db.TvboxBridgeConfig.autoRecovery = true;
    const extra = globalThis.decotvSupplementBridge;
    extra.failures = extra.openUntil = 0;
    resetBridgeIdentity('supplement');
    fetchMock.mockImplementation(async () => entry());
  });

  test.each([
    ['TOKEN', ''],
    ['URL', BRIDGE_URL],
    ['URL', extraUrl + '/other'],
    ['CONFIG_ID', CONFIG_ID],
    ['SOURCE_ID', ''],
    ['IDENTITY', 'auto'],
    ['REVISION', '0'],
    ['URL', 'https://a:b@series.test'],
  ])(
    'incomplete/conflicting deployment cannot activate via %s (%#)',
    async (name, value) => {
      process.env['TVBOX_SUPPLEMENT_' + name] = value;
      expect(supplementSettings()).toBeNull();
      expect((await getBridgeSites(OWNER)).map((s) => s.key)).toEqual([
        DEMO_KEY,
      ]);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each([
    { pluginVerified: false },
    { revision: 4 },
    { identity: IDENTITY },
    { configId: CONFIG_ID },
    { managed: { enabled: true, active: false } },
    { sources: [site, { ...site, sourceId: 'another' }] },
    { sources: [{ ...site, unavailableReason: 'disabled' }] },
    { sources: [{ ...site, sourceId: 'unexpected' }] },
    { sources: [{ ...site, adult: 'yes' }] },
    { sources: [{ ...site, capabilities: { search: true } }] },
  ])('rejects drift without losing the managed sites (%#)', async (invalid) => {
    fetchMock.mockResolvedValueOnce(entry(invalid));
    expect((await getBridgeSites(OWNER)).map((s) => s.key)).toEqual([DEMO_KEY]);
    expect(await currentBridgeIdentity()).toEqual({
      revision: 1,
      identity: IDENTITY,
    });
  });

  test('an identical class on two adapters cannot cross credentials, cached results or episode scope', async () => {
    const [main, secondary] = await getBridgeSites(OWNER);
    expect(main.key).toBe(DEMO_KEY);
    expect(secondary).toMatchObject({
      key,
      bridgeProvider: 'supplement',
      bridgeAuto: true,
    });
    expect(key).not.toBe(DEMO_KEY);
    const makeLine = (lineId, n) => ({
      lineId,
      episodes: Array.from({ length: n }, (_, i) => ({
        episodeId: 'e' + (i + 1),
        title: '第' + (i + 1) + '集',
      })),
    });
    const item = { title: 'Unique Test Series', videoId: 'same-id' };
    const lines = [
      makeLine('long', 18),
      makeLine('main', 12),
      makeLine('mirror', 12),
    ];
    for (const source of [secondary, main]) {
      fetchMock
        .mockResolvedValueOnce(makeJsonResponse({ items: [item] }))
        .mockResolvedValueOnce(makeJsonResponse({ video: item, lines }));
      const [result] = await searchBridge(source, item.title);
      expect(result.episodes).toHaveLength(source === main ? 18 : 12);
      expect(Boolean(result.bridge_supplement)).toBe(source === secondary);
      expect(parseBridgeEpisodeReference(result.episodes[0])).toMatchObject({
        ok: true,
        source: source.key,
        lineId: source === main ? 'long' : 'main',
      });
      if (source === secondary) {
        fetchMock.mockResolvedValueOnce(
          makeJsonResponse({
            type: 'hls',
            url: 'https://cdn.example/test.m3u8',
          }),
        );
        expect(
          (
            await resolveBridgeEpisode(result.episodes[0], {
              username: OWNER,
              origin,
            })
          ).resolved,
        ).toBe(true);
        db.TvboxBridgeConfig.enabled = false;
        expect(
          (
            await resolveBridgeEpisode(result.episodes[0], {
              username: OWNER,
              origin,
            })
          ).resolved,
        ).toBe(false);
        db.TvboxBridgeConfig.enabled = true;
      }
    }
    expect(fetchMock.mock.calls.map(([u]) => new URL(u).pathname)).toEqual([
      '/v1/sources',
      '/v1/search',
      '/v1/detail',
      '/v1/play',
      '/v1/search',
      '/v1/detail',
    ]);
    for (const [i, [u, opts]] of fetchMock.mock.calls.entries()) {
      expect(new URL(u).origin).toBe(i < 4 ? extraUrl : BRIDGE_URL);
      expect(opts.headers.authorization).toBe(
        'Bearer ' + (i < 4 ? token : BRIDGE_TOKEN),
      );
      if (opts.body)
        expect(JSON.parse(opts.body).configId).toBe(
          i < 4 ? configId : CONFIG_ID,
        );
    }
  });

  test('does not send other site IDs or identities to the supplemental plugin', async () => {
    for (const change of [
      { sourceId: 'other' },
      { identity: IDENTITY },
      { revision: 1 },
    ]) {
      await expect(
        bridgeApi.search(
          { ...scope, ...change, query: 'Demo', page: 1 },
          { timeoutMs: 1000 },
        ),
      ).rejects.toMatchObject({ code: 'not-approved' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a failed transport opens only the supplemental circuit, and primary resolution never waits on it', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    const before = bridgeCounters();
    for (let i = 0; i < 3; i++) {
      await expect(
        bridgeApi.detail({ ...scope, videoId: 'x' }, { timeoutMs: 1000 }),
      ).rejects.toMatchObject({ code: 'network' });
    }
    expect(bridgeCircuitOpen(Date.now(), 'supplement')).toBe(true);
    expect(bridgeCircuitOpen()).toBe(false);
    expect(bridgeCounters()).toEqual(before);
    expect((await findApiSite(DEMO_KEY, OWNER)).key).toBe(DEMO_KEY);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('direct supplemental lookup survives primary registry outage and rechecks per-user permission', async () => {
    resetBridgeIdentity();
    fetchMock.mockImplementation(async (url) => {
      if (url.startsWith(BRIDGE_URL)) throw new Error('offline');
      return entry();
    });
    expect((await findApiSite(key, OWNER)).key).toBe(key);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getBridgeSites(OWNER)).map((s) => s.key)).toEqual([key]);
    getUserEnabledApiKeys.mockReturnValue(new Set([DEMO_KEY]));
    expect(await findApiSite(key, OWNER)).toBeUndefined();
    getUserEnabledApiKeys.mockReturnValue(null);
    db.TvboxBridgeConfig.autoRecovery = false;
    expect(await getBridgeSites(OWNER, { playback: true })).toEqual([]);
    expect((await findApiSite(key, OWNER)).bridgeAuto).toBe(false);
    db.TvboxBridgeConfig.enabled = false;
    expect(await findApiSite(key, OWNER)).toBeUndefined();
  });

  test.each([
    ['正片'],
    ['中字', '特别版'],
    ['第1集', '第1集'],
    ['预告', '第1集'],
    ['', ''],
  ])(
    'does not treat a film or ambiguous list as series (%#)',
    async (...labels) => {
      const s = await findApiSite(key, OWNER);
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse({
          video: { title: 'Film' },
          lines: [
            {
              lineId: 'one',
              episodes: labels.map((title, i) => ({
                title,
                episodeId: 'n' + i,
              })),
            },
          ],
        }),
      );
      await expect(
        getBridgeDetail(s, encodeBridgeVideoId('film')),
      ).rejects.toMatchObject({ code: 'not-series' });
    },
  );

  test.each(['json', 'stream'])(
    '%s uses the main group first, the supplement on a miss and only then 5 CMS',
    async (kind) => {
      searchFromApi.mockImplementation(async (s) => [listing(s)]);
      await search(kind, '&stype=tv');
      expect(keys()).toEqual([DEMO_KEY]);
      expect(fetchMock).not.toHaveBeenCalled();
      searchFromApi.mockClear();
      searchFromApi.mockImplementation(async (s) =>
        s.key === key ? [listing(s)] : [],
      );
      const success = await search(kind, '&stype=tv');
      expect(keys()).toEqual([DEMO_KEY, key]);
      expect(success.results.map((r) => r.source)).toEqual([key]);
      expect(getAvailableApiSites).not.toHaveBeenCalled();
      searchFromApi.mockClear();
      getAvailableApiSites.mockResolvedValue(
        Array.from({ length: 8 }, (_, i) => ({
          key: 'standby-' + i,
          name: 'fallback ' + i,
          api: 'https://s' + i + '.example/',
        })),
      );
      searchFromApi.mockResolvedValue([]);
      await search(kind, '&stype=tv');
      expect(keys().slice(0, 2)).toEqual([DEMO_KEY, key]);
      expect(new Set(keys().slice(2)).size).toBe(5);
      searchFromApi.mockClear();
      await search(kind, '&stype=movie');
      expect(keys()).not.toContain(key);
      expect(keys()).toHaveLength(6);
    },
  );

  test('player keeps a spare in the TVBox stream, never dispatches CMS inside that phase', async () => {
    searchFromApi.mockImplementation(async (s) => [listing(s)]);
    const result = await search('stream', '&phase=primary&playback=1&stype=tv');
    expect(result.results.map((r) => r.source)).toEqual([DEMO_KEY, key]);
    expect(
      result.events
        .filter((e) => e.type === 'bridge_sites')
        .map((e) => e.totalSources),
    ).toEqual([1, 2]);
    expect(getAvailableApiSites).not.toHaveBeenCalled();
  });

  test('the owner sees a separate status without any secondary pins or credentials in the response', async () => {
    const url = origin + '/api/admin/tvbox/bridge';
    expect(
      (await bridgeAdminGET(makeReq(url, { username: 'other-user' }))).status,
    ).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async (u) => {
      if (u.startsWith(extraUrl)) return entry();
      if (u.endsWith('/health'))
        return makeJsonResponse({ ready: true, pluginVerified: true });
      return makeJsonResponse({
        configId: CONFIG_ID,
        revision: 1,
        identity: IDENTITY,
        sources: [site],
      });
    });
    const res = await bridgeAdminGET(makeReq(url));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.supplement).toEqual({ status: 'ready', name: 'Series', key });
    expect(data.saved.sources.map((s) => s.key)).toEqual([DEMO_KEY]);
    for (const value of [extraUrl, token, configId, identity])
      expect(JSON.stringify(data)).not.toContain(value);
    db.TvboxBridgeConfig.enabled = false;
    expect(
      (await (await bridgeAdminGET(makeReq(url))).json()).supplement.status,
    ).toBe('disabled');
  });

  test('a cached supplemental registry cannot mask drift on refresh or after a pin change', async () => {
    const cache = globalThis.decotvSupplementBridge;
    expect((await findApiSite(key, OWNER)).key).toBe(key);
    cache.identity.at = Date.now() - IDENTITY_TTL_MS - 1;
    fetchMock.mockResolvedValueOnce(entry({ identity: IDENTITY }));
    expect(await findApiSite(key, OWNER)).toBeUndefined();
    expect(cache.identity).toBeUndefined();
    expect(await findApiSite(key, OWNER)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resetBridgeIdentity('supplement');
    expect((await findApiSite(key, OWNER)).key).toBe(key);
    process.env.TVBOX_SUPPLEMENT_REVISION = '10';
    expect(await findApiSite(key, OWNER)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  test('parallel deployments leave the additional service disabled', async () => {
    process.env.TVBOX_SEARCH_MODE = 'parallel';
    expect(supplementSettings()).toBeNull();
    expect((await getBridgeSites(OWNER)).map((s) => s.key)).toEqual([DEMO_KEY]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('skip unrelated titles but keep a series behind a same-name movie without recording an outage', async () => {
    const { BridgeSearchStats } = require('@/lib/tvbox/playback-search');
    const { bridgeStageSnapshot } = require('@/lib/tvbox/source-adapters');
    const source = await findApiSite(key, OWNER);
    const title = 'Series With Multiple Versions';
    const movie = { videoId: 'm', title },
      series = { videoId: 'tv', title };
    const items = [
      { videoId: 'noise', title: 'Unrelated', year: '2024' },
      movie,
      series,
    ];
    const details = (video, labels) =>
      makeJsonResponse({
        video,
        lines: [
          {
            lineId: 'line',
            episodes: labels.map((title, i) => ({ episodeId: 'e' + i, title })),
          },
        ],
      });
    fetchMock
      .mockResolvedValueOnce(makeJsonResponse({ items }))
      .mockResolvedValueOnce(details(movie, ['正片']))
      .mockResolvedValueOnce(details(series, ['第01集', '第02集']));
    const playbackBridge = {
      year: '2024',
      stats: new BridgeSearchStats(),
      firstDetailDone: jest.fn(),
      emit: jest.fn(),
    };
    const result = await searchBridge(source, title, { playbackBridge });
    expect(result.map((r) => r.id)).toEqual([
      encodeBridgeVideoId(series.videoId),
    ]);
    expect(playbackBridge.emit).toHaveBeenCalledTimes(1);
    expect(playbackBridge.stats.partialReason).toBeUndefined();
    expect(bridgeStageSnapshot()[key].detail.ok).toBe(true);
    await searchBridge(source, title, { playbackBridge });
    expect(playbackBridge.stats.cacheStatus).toBe('hit');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  test('a stalled primary leaves time for the supplement and an ordinary primary hit cancels it', async () => {
    jest.useFakeTimers();
    const { searchBridgeGroups } = require('@/lib/tvbox/search-policy');
    const seen = [];
    let finish,
      match = false;
    const wait = new Promise((resolve) => {
      finish = resolve;
    });
    const run = (group, signal) => {
      seen.push({ group, signal });
      return group === 'primary' ? wait : new Promise(() => {});
    };
    const request = searchBridgeGroups(
      { playback: false, supplement: true },
      new AbortController().signal,
      run,
      () => match,
    );
    await jest.advanceTimersByTimeAsync(899);
    expect(seen.map((s) => s.group)).toEqual(['primary']);
    await jest.advanceTimersByTimeAsync(1);
    expect(seen.map((s) => s.group)).toEqual(['primary', 'supplement']);
    expect(seen[1].signal.aborted).toBe(false);
    match = true;
    finish();
    await request;
    expect(seen[1].signal.aborted).toBe(true);
    expect(seen[0].signal.aborted).toBe(false);
  });

  test('streamed main hits skip the ordinary extra lookup even when another main site hangs', async () => {
    jest.useFakeTimers();
    const { searchBridgeGroups } = require('@/lib/tvbox/search-policy');
    const controller = new AbortController();
    const run = jest.fn(() => new Promise(() => {}));
    const search = searchBridgeGroups(
      { playback: false, supplement: true },
      controller.signal,
      run,
      () => true,
    );
    await jest.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(1);
    controller.abort();
    await search;
    expect(jest.getTimerCount()).toBe(0);
  });

  test('an aborted player round closes both groups even if a backend ignores the deadline', async () => {
    jest.useFakeTimers();
    const { searchBridgeGroups } = require('@/lib/tvbox/search-policy');
    const controller = new AbortController();
    const run = jest.fn(() => new Promise(() => {}));
    const args = [
      { playback: true, supplement: true },
      controller.signal,
      run,
      () => true,
    ];
    const search = searchBridgeGroups(...args);
    await jest.advanceTimersByTimeAsync(1000);
    controller.abort();
    await search;
    await searchBridgeGroups(...args);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});
