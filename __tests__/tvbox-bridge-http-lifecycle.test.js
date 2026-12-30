/** @jest-environment node */
/* global jest, beforeEach, expect, it, describe, setImmediate */

jest.mock('@/lib/auth', () => {
  const actual = jest.requireActual('@/lib/auth');
  return {
    ...actual,
    verifyApiAuth: jest.fn(() => ({ isValid: true, isLocalMode: false })),
    getAuthInfoFromCookie: jest.fn(),
  };
});

jest.mock('@/lib/config', () => {
  const actual = jest.requireActual('@/lib/config');
  return {
    ...actual,
    getConfig: jest.fn(),
  };
});

jest.mock('@/lib/search-expansion', () => {
  const actual = jest.requireActual('@/lib/search-expansion');
  return {
    ...actual,
    findApiSite: jest.fn(),
  };
});

jest.mock('@/lib/playback-probe', () => {
  const actual = jest.requireActual('@/lib/playback-probe');
  return {
    ...actual,
    probePlaybackUrl: jest.fn(),
  };
});

jest.mock('@/lib/tvbox/bridge-client', () => {
  const actual = jest.requireActual('@/lib/tvbox/bridge-client');
  return {
    ...actual,
    bridgeSettings: jest.fn(() => ({
      url: 'http://127.0.0.1:18090',
      token: 'test-token',
      configId: 'cfg-test',
    })),
    currentBridgeIdentity: jest.fn(),
    bridgeCircuitOpen: jest.fn(() => false),
    bridgeApi: {
      ...actual.bridgeApi,
      play: jest.fn(),
      detail: jest.fn(),
    },
  };
});

jest.mock('@/lib/tvbox/playback-cache', () => {
  const actual = jest.requireActual('@/lib/tvbox/playback-cache');
  return {
    ...actual,
    resolveBridgeEpisode: jest.fn((...args) =>
      actual.resolveBridgeEpisode(...args),
    ),
  };
});

const { NextRequest } = require('next/server');
const { getAuthInfoFromCookie } = require('@/lib/auth');
const { getConfig } = require('@/lib/config');
const { findApiSite } = require('@/lib/search-expansion');
const { probePlaybackUrl } = require('@/lib/playback-probe');
const {
  bridgeApi,
  currentBridgeIdentity,
  BridgeError,
} = require('@/lib/tvbox/bridge-client');
const {
  bridgeEpisodeReference,
  getBridgeSites,
} = require('@/lib/tvbox/source-adapters');
const actualPlaybackCache = jest.requireActual('@/lib/tvbox/playback-cache');
const {
  forgetBridgeMedia,
  resolveBridgeEpisode,
} = require('@/lib/tvbox/playback-cache');
const { GET: probeGET } = require('@/app/api/playback/probe/route');
const { GET: resolveGET } = require('@/app/api/playback/resolve/route');
const { GET: episodeGET } = require('@/app/api/tvbox/episode/route');

const ORIGIN = 'https://decotv.example';
const SITE = {
  key: 'bridge_0123456789abcdef',
  name: 'Bridge Demo',
  api: 'bridge://demo',
  bridgeSourceId: 'demo',
  bridgeRevision: 1,
  bridgeIdentity: 'sha256:' + 'a'.repeat(64),
  bridgeAuto: true,
};
const CMS_SITE = {
  key: 'cms-ok',
  name: 'CMS OK',
  api: 'https://cms.example/api.php',
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRefPath(
  videoId,
  episodeId = 'ep-1',
  site = SITE,
  now = Date.now(),
) {
  return bridgeEpisodeReference(site, videoId, 'line-1', episodeId, now);
}

function makeRef(videoId, episodeId = 'ep-1', site = SITE, now = Date.now()) {
  return `${ORIGIN}${makeRefPath(videoId, episodeId, site, now)}`;
}

function makeExpiredRef(videoId, episodeId = 'ep-1', site = SITE) {
  return makeRef(videoId, episodeId, site, Date.now() - 13 * 60 * 60 * 1000);
}

function makeDetailPayload(videoId, episodeId = 'ep-1') {
  return {
    video: { videoId, title: `Title ${videoId}` },
    lines: [
      {
        lineId: 'line-1',
        name: 'Default',
        episodes: [{ episodeId, title: '第1集', order: 1 }],
      },
    ],
  };
}

function baseConfig(overrides = {}) {
  return {
    SiteConfig: {
      SiteName: 'DecoTV',
      PreferredMinHeight: 720,
      FluidSearch: false,
    },
    UserConfig: { Users: [] },
    SourceConfig: [],
    TvboxBridgeConfig: {
      enabled: true,
      autoRecovery: true,
      configId: 'cfg-test',
      revision: 1,
      identity: SITE.bridgeIdentity,
      updatedAt: '2026-12-13T00:00:00.000Z',
      sources: [{ id: 'demo', key: SITE.key, name: SITE.name }],
    },
    ...overrides,
  };
}

function makeReq(path, username = 'alice') {
  getAuthInfoFromCookie.mockReturnValue({ username });
  return new NextRequest(`${ORIGIN}${path}`, {
    headers: { host: 'decotv.example', 'x-forwarded-proto': 'https' },
  });
}

function resetAll() {
  forgetBridgeMedia();
  const state = globalThis.decotvBridgePlaybackV2;
  if (state) {
    state.entries.clear();
    state.pending.clear();
    state.refreshPending.clear();
    state.generation.clear();
    state.inFlight?.clear();
    state.activeResolves?.clear();
  }
}

function expectNoMediaLeak(body) {
  expect(body.resolvedUrl || '').toBe('');
  expect(body.playbackUrl || '').toBe('');
  expect(body.referer).toBeUndefined();
  expect(JSON.stringify(body)).not.toContain('203.0.113.4');
  expect(JSON.stringify(body)).not.toContain('/api/proxy/m3u8-filter');
}

function expectCleanState() {
  const state = globalThis.decotvBridgePlaybackV2;
  expect(state.activeResolves?.size ?? 0).toBe(0);
  expect(state.inFlight?.size ?? 0).toBe(0);
  expect(state.pending.size).toBe(0);
  expect(state.refreshPending.size).toBe(0);
}

function expectSignedManifest(body) {
  const { verifyM3U8ProxySignature } = require('@/lib/m3u8-proxy');
  expect(body.proxied).toBe(true);
  expect(body.resolvedUrl).toBe(body.playbackUrl);
  const target = new URL(body.playbackUrl);
  expect(target.origin).toBe('https://decotv.example');
  expect(target.pathname).toBe('/api/proxy/m3u8-filter');
  const query = target.searchParams;
  expect(
    verifyM3U8ProxySignature(
      query.get('url'),
      query.get('referer') || undefined,
      query.get('sig'),
    ),
  ).toBe(true);
  return query;
}

let playSeq = 0;

describe('TVBox Bridge HTTP lifecycle revocation & strict error codes (P1-B04 & P2-B02)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getAuthInfoFromCookie.mockReset();
    getConfig.mockReset();
    findApiSite.mockReset();
    probePlaybackUrl.mockReset();
    currentBridgeIdentity.mockReset();
    bridgeApi.play.mockReset();
    bridgeApi.detail.mockReset();
    resolveBridgeEpisode.mockReset();
    resolveBridgeEpisode.mockImplementation((...args) =>
      actualPlaybackCache.resolveBridgeEpisode(...args),
    );
    resetAll();
    getAuthInfoFromCookie.mockReturnValue({ username: 'alice' });
    getConfig.mockResolvedValue(baseConfig());
    findApiSite.mockImplementation(async (sourceKey) => {
      if (sourceKey === SITE.key) return SITE;
      if (sourceKey === CMS_SITE.key) return CMS_SITE;
      return undefined;
    });
    currentBridgeIdentity.mockResolvedValue({
      configId: 'cfg-test',
      revision: 1,
      identity: SITE.bridgeIdentity,
    });
    bridgeApi.play.mockImplementation(async () => ({
      type: 'hls',
      url: `https://203.0.113.4:8000/v-${++playSeq}/index.m3u8`,
      headers: { Referer: 'https://203.0.113.4:8000/' },
      expiresAt: null,
    }));
    probePlaybackUrl.mockResolvedValue({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      loadSpeed: '5 MB/s',
      speedKBps: 5000,
      pingTime: 50,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });
  });

  it('R6-01: revoking site during probePlaybackUrl() denies probe response with zero media leak', async () => {
    const probeGate = deferred();
    probePlaybackUrl.mockReturnValueOnce(probeGate.promise);

    const ref = makeRef('r6-01');
    const req = makeReq(
      `/api/playback/probe?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
    );
    const p = probeGET(req);
    await new Promise((r) => setImmediate(r));

    // Revoke while probePlaybackUrl is in flight
    findApiSite.mockResolvedValue(undefined);
    forgetBridgeMedia(new Set());

    probeGate.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });

    const res = await p;
    const body = await res.json();
    expect(body.status).toBe('failed');
    expect(body.hasError).toBe(true);
    expect(body.bridgeCode).toBe('not-approved');
    expectNoMediaLeak(body);
    expectCleanState();
  });

  it('R6-02: disabling entire Bridge during probePlaybackUrl() denies probe and skips refresh', async () => {
    const probeGate = deferred();
    probePlaybackUrl.mockReturnValueOnce(probeGate.promise);

    const ref = makeRef('r6-02');
    const p = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    findApiSite.mockResolvedValue(undefined);
    forgetBridgeMedia(new Set());

    probeGate.resolve({
      status: 'failed',
      hasError: true,
      httpStatus: 403,
      mediaErrorKind: 'upstream-auth-refused',
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });

    const body = await (await p).json();
    expect(body.status).toBe('failed');
    expect(body.bridgeCode).toBe('not-approved');
    expect(bridgeApi.play).toHaveBeenCalledTimes(1);
    expectNoMediaLeak(body);
    expectCleanState();
  });

  it('R6-03: ABA revoke + immediate same-params re-approve during probePlaybackUrl() rejects old request in both completion orders', async () => {
    // Order A: old finishes BEFORE new
    const oldProbe = deferred();
    const newProbe = deferred();
    probePlaybackUrl
      .mockReturnValueOnce(oldProbe.promise)
      .mockReturnValueOnce(newProbe.promise);
    let seq = 0;
    bridgeApi.play.mockImplementation(async () => ({
      type: 'hls',
      url: `https://203.0.113.4:8000/aba-${++seq}/index.m3u8`,
      headers: {},
      expiresAt: null,
    }));

    const ref = makeRef('r6-03-a');
    const oldP = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    // Revoke then immediately re-approve with identical source/revision/identity
    forgetBridgeMedia(new Set());
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: SITE.bridgeRevision,
      identity: SITE.bridgeIdentity,
      autoRecovery: true,
    });

    const newP = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    oldProbe.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/aba-1/index.m3u8',
    });
    const oldBody = await (await oldP).json();
    expect(oldBody.status).toBe('failed');
    expect(oldBody.bridgeCode).toBe('not-approved');
    expectNoMediaLeak(oldBody);

    newProbe.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/aba-2/index.m3u8',
    });
    const newBody = await (await newP).json();
    expect(newBody.status).toBe('ok');
    expect(newBody.playbackUrl).toContain('aba-2');

    // Order B: new finishes BEFORE old
    const oldProbeB = deferred();
    const newProbeB = deferred();
    probePlaybackUrl
      .mockReturnValueOnce(oldProbeB.promise)
      .mockReturnValueOnce(newProbeB.promise);
    const refB = makeRef('r6-03-b');
    const oldPB = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(refB)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    forgetBridgeMedia(new Set());
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: SITE.bridgeRevision,
      identity: SITE.bridgeIdentity,
      autoRecovery: true,
    });

    const newPB = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(refB)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    newProbeB.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/aba-4/index.m3u8',
    });
    const newBodyB = await (await newPB).json();
    expect(newBodyB.status).toBe('ok');

    oldProbeB.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/aba-3/index.m3u8',
    });
    const oldBodyB = await (await oldPB).json();
    expect(oldBodyB.status).toBe('failed');
    expect(oldBodyB.bridgeCode).toBe('not-approved');
    expectNoMediaLeak(oldBodyB);
    expectCleanState();
  });

  it('R6-04: plugin identity change during probePlaybackUrl() returns reference-stale while new identity succeeds', async () => {
    const probeGate = deferred();
    probePlaybackUrl.mockReturnValueOnce(probeGate.promise);

    const oldRef = makeRef('r6-04');
    const oldP = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(oldRef)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    const newSite = { ...SITE, bridgeIdentity: 'sha256:' + 'd'.repeat(64) };
    findApiSite.mockResolvedValue(newSite);
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: newSite.bridgeRevision,
      identity: newSite.bridgeIdentity,
      autoRecovery: true,
    });

    probeGate.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });

    const oldBody = await (await oldP).json();
    expect(oldBody.status).toBe('failed');
    expect(oldBody.bridgeCode).toBe('reference-stale');
    expectNoMediaLeak(oldBody);

    // New identity request succeeds
    const newRef = makeRef('r6-04', 'ep-1', newSite);
    const newBody = await (
      await probeGET(
        makeReq(
          `/api/playback/probe?url=${encodeURIComponent(newRef)}&source=${SITE.key}`,
        ),
      )
    ).json();
    expect(newBody.status).toBe('ok');
    expectCleanState();
  });

  it('R6-05: revision change during probePlaybackUrl() returns strict reference-stale', async () => {
    const probeGate = deferred();
    probePlaybackUrl.mockReturnValueOnce(probeGate.promise);

    const oldRef = makeRef('r6-05');
    const oldP = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(oldRef)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    const rev2Site = { ...SITE, bridgeRevision: 2 };
    findApiSite.mockResolvedValue(rev2Site);
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: 2,
      identity: SITE.bridgeIdentity,
      autoRecovery: true,
    });

    probeGate.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });

    const oldBody = await (await oldP).json();
    expect(oldBody.status).toBe('failed');
    expect(oldBody.bridgeCode).toBe('reference-stale');
    expectNoMediaLeak(oldBody);
    expectCleanState();
  });

  it('R6-06: disabling only autoRecovery during probePlaybackUrl() rejects auto=1 while keeping manual auto=0 working', async () => {
    const autoGate = deferred();
    const manualGate = deferred();
    probePlaybackUrl
      .mockReturnValueOnce(autoGate.promise)
      .mockReturnValueOnce(manualGate.promise);

    const refA = makeRef('r6-06-auto');
    const refM = makeRef('r6-06-manual');
    const pAuto = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(refA)}&source=${SITE.key}&auto=1`,
      ),
    );
    const pManual = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(refM)}&source=${SITE.key}&auto=0`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    const manualOnly = { ...SITE, bridgeAuto: false };
    findApiSite.mockResolvedValue(manualOnly);
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: SITE.bridgeRevision,
      identity: SITE.bridgeIdentity,
      autoRecovery: false,
    });

    autoGate.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });
    manualGate.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });

    const [autoBody, manualBody] = await Promise.all([
      pAuto.then((r) => r.json()),
      pManual.then((r) => r.json()),
    ]);
    expect(autoBody.status).toBe('failed');
    expect(autoBody.bridgeCode).toBe('auto-not-allowed');
    expectNoMediaLeak(autoBody);
    expect(manualBody.status).toBe('ok');
    const manifest = expectSignedManifest(manualBody);
    expect(manifest.get('url')).toMatch(
      /^https:\/\/203\.0\.113\.4:8000\/v-\d+\/index\.m3u8$/,
    );
    expect(manifest.get('referer')).toBe('https://203.0.113.4:8000/');
    expectCleanState();
  });

  it('R6-07: user A losing permission during probePlaybackUrl() is denied while user B succeeds', async () => {
    const gateA = deferred();
    const gateB = deferred();
    probePlaybackUrl
      .mockReturnValueOnce(gateA.promise)
      .mockReturnValueOnce(gateB.promise);

    const refA = makeRef('r6-07-a');
    const refB = makeRef('r6-07-b');
    const reqA = makeReq(
      `/api/playback/probe?url=${encodeURIComponent(refA)}&source=${SITE.key}`,
      'alice',
    );
    const pA = probeGET(reqA);
    const reqB = makeReq(
      `/api/playback/probe?url=${encodeURIComponent(refB)}&source=${SITE.key}`,
      'bob',
    );
    const pB = probeGET(reqB);
    await new Promise((r) => setImmediate(r));

    // Alice loses site permission; Bob keeps it
    findApiSite.mockImplementation(async (sourceKey, user) => {
      if (sourceKey === SITE.key && user === 'bob') return SITE;
      return undefined;
    });

    gateA.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });
    gateB.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });

    const [bodyA, bodyB] = await Promise.all([
      pA.then((r) => r.json()),
      pB.then((r) => r.json()),
    ]);
    expect(bodyA.status).toBe('failed');
    expect(bodyA.bridgeCode).toBe('not-approved');
    expectNoMediaLeak(bodyA);
    expect(bodyB.status).toBe('ok');
    expectCleanState();
  });

  it('R6-08: revoking after probe returns 403 and before forced refresh prevents refresh play() and never leaks old URL', async () => {
    const probeGate = deferred();
    probePlaybackUrl.mockReturnValueOnce(probeGate.promise);

    const ref = makeRef('r6-08');
    const p = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    findApiSite.mockResolvedValue(undefined);
    forgetBridgeMedia(new Set());

    probeGate.resolve({
      status: 'failed',
      hasError: true,
      httpStatus: 403,
      mediaErrorKind: 'upstream-auth-refused',
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/v1/index.m3u8',
    });

    const body = await (await p).json();
    expect(body.status).toBe('failed');
    expect(body.bridgeCode).toBe('not-approved');
    expect(bridgeApi.play).toHaveBeenCalledTimes(1);
    expectNoMediaLeak(body);
    expectCleanState();
  });

  it('R6-09: revoking during forced refresh prevents second probe and never falls back to old or refreshed URL', async () => {
    const refreshPlayGate = deferred();
    bridgeApi.play
      .mockResolvedValueOnce({
        type: 'hls',
        url: 'https://203.0.113.4:8000/r6-09-old/index.m3u8',
        headers: {},
        expiresAt: null,
      })
      .mockReturnValueOnce(refreshPlayGate.promise);

    probePlaybackUrl.mockResolvedValueOnce({
      status: 'failed',
      hasError: true,
      httpStatus: 403,
      mediaErrorKind: 'upstream-auth-refused',
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/r6-09-old/index.m3u8',
    });

    const ref = makeRef('r6-09');
    const p = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Revoke while forced refresh bridgeApi.play() is in flight
    findApiSite.mockResolvedValue(undefined);
    forgetBridgeMedia(new Set());

    refreshPlayGate.resolve({
      type: 'hls',
      url: 'https://203.0.113.4:8000/new-v2/index.m3u8',
      headers: {},
      expiresAt: null,
    });

    const body = await (await p).json();
    expect(body.status).toBe('failed');
    expect(body.bridgeCode).toBe('not-approved');
    expect(probePlaybackUrl).toHaveBeenCalledTimes(1);
    expectNoMediaLeak(body);
    expect(globalThis.decotvBridgePlaybackV2.entries.size).toBe(0);
    expectCleanState();
  });

  it('R6-10: revoking during second probe after forced refresh denies response with zero URL leak', async () => {
    const secondProbeGate = deferred();
    bridgeApi.play
      .mockResolvedValueOnce({
        type: 'hls',
        url: 'https://203.0.113.4:8000/r6-10-old/index.m3u8',
        headers: {},
        expiresAt: null,
      })
      .mockResolvedValueOnce({
        type: 'hls',
        url: 'https://203.0.113.4:8000/r6-10-new/index.m3u8',
        headers: {},
        expiresAt: null,
      });
    probePlaybackUrl
      .mockResolvedValueOnce({
        status: 'failed',
        hasError: true,
        httpStatus: 403,
        mediaErrorKind: 'upstream-auth-refused',
        mediaType: 'hls',
        resolvedUrl: 'https://203.0.113.4:8000/r6-10-old/index.m3u8',
      })
      .mockReturnValueOnce(secondProbeGate.promise);

    const ref = makeRef('r6-10');
    const p = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Revoke while second probe is in flight
    findApiSite.mockResolvedValue(undefined);
    forgetBridgeMedia(new Set());

    secondProbeGate.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: 'https://203.0.113.4:8000/new-v2/index.m3u8',
    });

    const body = await (await p).json();
    expect(body.status).toBe('failed');
    expect(body.bridgeCode).toBe('not-approved');
    expectNoMediaLeak(body);
    expectCleanState();
  });

  it('R6-11: revoking or changing identity during resolve route getConfig() returns failure with zero proxy/direct URL', async () => {
    const cfgGate = deferred();
    getConfig.mockReturnValueOnce(cfgGate.promise);

    const ref = makeRef('r6-11');
    const p = resolveGET(
      makeReq(
        `/api/playback/resolve?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    // Revoke while /api/playback/resolve is awaiting getConfig()
    findApiSite.mockResolvedValue(undefined);
    forgetBridgeMedia(new Set());

    cfgGate.resolve(baseConfig());
    const res = await p;
    const body = await res.json();
    expect(res.status).toBe(502);
    expect(body.resolved).toBe(false);
    expect(body.bridgeCode).toBe('not-approved');
    expectNoMediaLeak(body);
    expectCleanState();
  });

  it('R6-12: revoking during /api/tvbox/episode getConfig() blocks 302 Location redirect', async () => {
    const cfgGate = deferred();
    getConfig.mockReturnValueOnce(cfgGate.promise);

    const refPath = makeRefPath('r6-12');
    const p = episodeGET(makeReq(refPath));
    await new Promise((r) => setImmediate(r));

    // Revoke while /api/tvbox/episode is awaiting getConfig() before 302
    findApiSite.mockResolvedValue(undefined);
    forgetBridgeMedia(new Set());

    cfgGate.resolve(baseConfig());
    const res = await p;
    expect(res.status).toBe(502);
    expect(res.headers.get('location')).toBeNull();
    const body = await res.json();
    expect(body.bridgeCode).toBe('not-approved');
    expectNoMediaLeak(body);
    expectCleanState();
  });

  it('R6-13: ABA revoke + immediate same-params re-approve during HTTP route initial findApiSite() rejects stale request', async () => {
    const siteGate = deferred();
    findApiSite.mockReturnValueOnce(siteGate.promise);

    const ref = makeRef('r6-13');
    const p = resolveGET(
      makeReq(
        `/api/playback/resolve?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));

    // Revoke then immediately re-approve with identical params
    forgetBridgeMedia(new Set());
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: SITE.bridgeRevision,
      identity: SITE.bridgeIdentity,
      autoRecovery: true,
    });

    // Stale initial findApiSite finally resolves with old SITE
    siteGate.resolve(SITE);
    const res = await p;
    const body = await res.json();
    expect(res.status).toBe(502);
    expect(body.resolved).toBe(false);
    expect(body.bridgeCode).toBe('not-approved');
    expect(bridgeApi.play).not.toHaveBeenCalled();
    expectNoMediaLeak(body);
    expectCleanState();
  });

  it('R6-14: getBridgeSites() re-checks user/group enabledApis after awaiting currentBridgeIdentity()', async () => {
    const idGate = deferred();
    currentBridgeIdentity.mockReturnValueOnce(idGate.promise);

    // Initially alice is allowed SITE.key
    getConfig.mockResolvedValueOnce(
      baseConfig({
        UserConfig: {
          Users: [{ username: 'alice', role: 'user', enabledApis: [SITE.key] }],
        },
      }),
    );

    const p = getBridgeSites('alice');
    await new Promise((r) => setImmediate(r));

    // While currentBridgeIdentity() is pending, alice's enabledApis is narrowed to exclude SITE.key
    getConfig.mockResolvedValue(
      baseConfig({
        UserConfig: {
          Users: [{ username: 'alice', role: 'user', enabledApis: ['cms-ok'] }],
        },
      }),
    );

    idGate.resolve({
      configId: 'cfg-test',
      revision: 1,
      identity: SITE.bridgeIdentity,
    });

    const sites = await p;
    expect(sites).toEqual([]);
  });

  it('R6-15: strict error code matrix across normal resolve, forced refresh, expired detail, and revocation priority', async () => {
    // 1. In-flight normal resolve + identity change -> reference-stale
    const playIdGate = deferred();
    bridgeApi.play.mockReturnValueOnce(playIdGate.promise);
    const p1 = resolveBridgeEpisode(makeRef('r6-15-id'), {
      username: 'alice',
      origin: ORIGIN,
    });
    await Promise.resolve();
    await Promise.resolve();
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: 1,
      identity: 'sha256:' + 'e'.repeat(64),
      autoRecovery: true,
    });
    playIdGate.resolve({
      type: 'hls',
      url: 'https://203.0.113.4:8000/r6-15-1/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const r1 = await p1;
    expect(r1.resolved).toBe(false);
    expect(r1.bridgeCode).toBe('reference-stale');

    // 2. In-flight forced refresh + revision change -> reference-stale
    bridgeApi.play.mockResolvedValueOnce({
      type: 'hls',
      url: 'https://203.0.113.4:8000/r6-15-2a/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const ref2 = makeRef('r6-15-rev');
    const first2 = await resolveBridgeEpisode(ref2, {
      username: 'alice',
      origin: ORIGIN,
    });
    const refreshGate = deferred();
    bridgeApi.play.mockReturnValueOnce(refreshGate.promise);
    const p2 = resolveBridgeEpisode(ref2, {
      username: 'alice',
      origin: ORIGIN,
      refresh: true,
      failedVersion: first2.mediaVersion,
    });
    await Promise.resolve();
    await Promise.resolve();
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: 2,
      identity: SITE.bridgeIdentity,
      autoRecovery: true,
    });
    refreshGate.resolve({
      type: 'hls',
      url: 'https://203.0.113.4:8000/r6-15-2b/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const r2 = await p2;
    expect(r2.resolved).toBe(false);
    expect(r2.bridgeCode).toBe('reference-stale');

    // 3. Priority: explicit revoke AFTER identity change upgrades to not-approved,
    // and identity change AFTER explicit revoke stays not-approved.
    const d1 = deferred();
    bridgeApi.detail.mockReturnValueOnce(d1.promise);
    const p3 = resolveBridgeEpisode(makeExpiredRef('r6-15-prio'), {
      username: 'alice',
      origin: ORIGIN,
    });
    await Promise.resolve();
    await Promise.resolve();
    forgetBridgeMedia(new Set()); // explicit revoke -> not-approved
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: 2,
      identity: 'sha256:' + 'f'.repeat(64),
    }); // identity/rev change must NOT downgrade not-approved
    d1.resolve(makeDetailPayload('r6-15-prio'));
    const r3 = await p3;
    expect(r3.resolved).toBe(false);
    expect(r3.bridgeCode).toBe('not-approved');
    expectCleanState();
  });

  it('R6-16: releases activeResolves and all auxiliary structures on success, failure, config error, and timeout', async () => {
    // Normal success
    const okRes = await resolveGET(
      makeReq(
        `/api/playback/resolve?url=${encodeURIComponent(makeRef('r6-16-ok'))}&source=${SITE.key}`,
      ),
    );
    expect(okRes.status).toBe(200);

    // Config error during resolve
    getConfig.mockRejectedValueOnce(new Error('config-boom'));
    await resolveGET(
      makeReq(
        `/api/playback/resolve?url=${encodeURIComponent(makeRef('r6-16-cfg'))}&source=${SITE.key}`,
      ),
    );

    // Probe error
    probePlaybackUrl.mockRejectedValueOnce(new Error('probe-timeout'));
    await probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(makeRef('r6-16-pe'))}&source=${SITE.key}`,
      ),
    );

    // Detail timeout
    bridgeApi.detail.mockRejectedValueOnce(
      new BridgeError('timeout', 'detail'),
    );
    await resolveGET(
      makeReq(
        `/api/playback/resolve?url=${encodeURIComponent(makeExpiredRef('r6-16-dt'))}&source=${SITE.key}`,
      ),
    );

    expectCleanState();
    expect(globalThis.decotvBridgePlaybackV2.entries.size).toBeLessThanOrEqual(
      2000,
    );
    expect(
      globalThis.decotvBridgePlaybackV2.generation.size,
    ).toBeLessThanOrEqual(2000);
  });

  it('R6-17: cache hit adds zero play()/detail() calls and native CMS bypasses Bridge lifecycle completely', async () => {
    const ref = makeRef('r6-17-hit');
    const r1 = await resolveGET(
      makeReq(
        `/api/playback/resolve?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    expect(r1.status).toBe(200);
    expect(bridgeApi.play).toHaveBeenCalledTimes(1);
    expect(bridgeApi.detail).not.toHaveBeenCalled();

    // Second request hits server cache: ZERO new play() or detail() calls
    const r2 = await resolveGET(
      makeReq(
        `/api/playback/resolve?url=${encodeURIComponent(ref)}&source=${SITE.key}`,
      ),
    );
    expect(r2.status).toBe(200);
    expect(bridgeApi.play).toHaveBeenCalledTimes(1);
    expect(bridgeApi.detail).not.toHaveBeenCalled();

    // Native CMS request does not register in Bridge activeResolves or call Bridge APIs
    const cmsUrl = 'https://203.0.113.4:8000/plain/index.m3u8';
    const probeGate = deferred();
    probePlaybackUrl.mockReturnValueOnce(probeGate.promise);
    const cmsP = probeGET(
      makeReq(
        `/api/playback/probe?url=${encodeURIComponent(cmsUrl)}&source=${CMS_SITE.key}`,
      ),
    );
    await new Promise((r) => setImmediate(r));
    expect(globalThis.decotvBridgePlaybackV2.activeResolves?.size ?? 0).toBe(0);
    probeGate.resolve({
      status: 'ok',
      playable: true,
      hasError: false,
      quality: '1080p',
      speedKBps: 5000,
      mediaType: 'hls',
      resolvedUrl: cmsUrl,
    });
    const cmsBody = await (await cmsP).json();
    expect(cmsBody.status).toBe('ok');
    expect(bridgeApi.play).toHaveBeenCalledTimes(1);
    expectCleanState();
  });

  // ---------------------------------------------------------------------------
  // Round 7: P1-B04 forced-refresh failure branch closure (R7-01 .. R7-10)
  // ---------------------------------------------------------------------------
  describe('Round 7: forced-refresh failure branch closure (R7-01..R7-10)', () => {
    function expectSafeRefreshFailure(body, oldUrl, oldMediaVersion) {
      expect(body.status).toBe('failed');
      expect(body.hasError).toBe(true);
      expect(body.resolved).not.toBe(true);
      expect(body.proxied).toBe(false);
      expect(body.playbackUrl || '').toBe('');
      expect(body.resolvedUrl || '').toBe('');
      expect(body.referer).toBeUndefined();
      expect(body.mediaVersion).toBeUndefined();
      const raw = JSON.stringify(body);
      if (oldUrl) expect(raw).not.toContain(oldUrl);
      if (oldMediaVersion) expect(raw).not.toContain(oldMediaVersion);
      expect(raw).not.toContain('203.0.113.4');
      expect(raw).not.toContain('/api/proxy/m3u8-filter');
    }

    it('R7-01: first probe 403 + forced refresh timeout returns safe failure with no old URL and no 2nd probe', async () => {
      const oldUrl = `https://203.0.113.4:8000/r7-01-old-${++playSeq}/index.m3u8`;
      bridgeApi.play
        .mockResolvedValueOnce({
          type: 'hls',
          url: oldUrl,
          headers: { Referer: 'https://203.0.113.4:8000/r7-01-ref' },
          expiresAt: null,
        })
        .mockRejectedValueOnce(new BridgeError('timeout', 'play'));

      probePlaybackUrl.mockResolvedValueOnce({
        status: 'failed',
        hasError: true,
        httpStatus: 403,
        mediaErrorKind: 'upstream-auth-refused',
        failureKind: 'manifest',
        mediaType: 'hls',
        resolvedUrl: oldUrl,
      });

      const res = await probeGET(
        makeReq(
          `/api/playback/probe?url=${encodeURIComponent(makeRef('r7-01'))}&source=${SITE.key}`,
        ),
      );
      const body = await res.json();
      expectSafeRefreshFailure(body, oldUrl);
      expect(body.bridgeCode).toBe('timeout');
      expect(body.failureKind).toBe('timeout');
      expect(probePlaybackUrl).toHaveBeenCalledTimes(1);
      expect(bridgeApi.play).toHaveBeenCalledTimes(2);
      expectCleanState();
    });

    it('R7-02: first probe 403 + forced refresh unavailable preserves error classification and leaks nothing', async () => {
      const oldUrl = `https://203.0.113.4:8000/r7-02-old-${++playSeq}/index.m3u8`;
      bridgeApi.play
        .mockResolvedValueOnce({
          type: 'hls',
          url: oldUrl,
          headers: { Referer: 'https://203.0.113.4:8000/r7-02-ref' },
          expiresAt: null,
        })
        .mockRejectedValueOnce(new BridgeError('unavailable', 'play'));

      probePlaybackUrl.mockResolvedValueOnce({
        status: 'failed',
        hasError: true,
        httpStatus: 403,
        mediaErrorKind: 'upstream-auth-refused',
        failureKind: 'manifest',
        mediaType: 'hls',
        resolvedUrl: oldUrl,
      });

      const res = await probeGET(
        makeReq(
          `/api/playback/probe?url=${encodeURIComponent(makeRef('r7-02'))}&source=${SITE.key}`,
        ),
      );
      const body = await res.json();
      expectSafeRefreshFailure(body, oldUrl);
      expect(body.bridgeCode).toBe('unavailable');
      expect(body.bridgeCode).not.toBe('not-approved');
      expect(probePlaybackUrl).toHaveBeenCalledTimes(1);
      expectCleanState();
    });

    it('R7-03: first probe 410 + forced refresh expired does not recover expired media URL', async () => {
      const oldUrl = `https://203.0.113.4:8000/r7-03-old-${++playSeq}/index.m3u8`;
      bridgeApi.play
        .mockResolvedValueOnce({
          type: 'hls',
          url: oldUrl,
          headers: {},
          expiresAt: null,
        })
        .mockRejectedValueOnce(new BridgeError('expired', 'play'));

      probePlaybackUrl.mockResolvedValueOnce({
        status: 'failed',
        hasError: true,
        httpStatus: 410,
        mediaErrorKind: 'upstream-media-expired',
        failureKind: 'manifest',
        mediaType: 'hls',
        resolvedUrl: oldUrl,
      });

      const res = await probeGET(
        makeReq(
          `/api/playback/probe?url=${encodeURIComponent(makeRef('r7-03'))}&source=${SITE.key}`,
        ),
      );
      const body = await res.json();
      expectSafeRefreshFailure(body, oldUrl);
      expect(body.bridgeCode).toBe('expired');
      expect(probePlaybackUrl).toHaveBeenCalledTimes(1);
      expectCleanState();
    });

    it('R7-04: forced refresh returning null, undefined, empty URL, invalid URL, or resolved:false all return safe failure', async () => {
      const cases = [
        { name: 'null', value: null },
        { name: 'undefined', value: undefined },
        {
          name: 'empty-url',
          value: {
            originalUrl: 'orig',
            resolvedUrl: '',
            mediaType: 'hls',
            resolved: true,
          },
        },
        {
          name: 'invalid-url',
          value: {
            originalUrl: 'orig',
            resolvedUrl: 'http://[::invalid',
            mediaType: 'hls',
            resolved: true,
          },
        },
        {
          name: 'resolved-false',
          value: {
            originalUrl: 'orig',
            resolvedUrl: 'https://203.0.113.4:8000/not-resolved/index.m3u8',
            mediaType: 'hls',
            resolved: false,
          },
        },
      ];

      for (const c of cases) {
        const oldUrl = `https://203.0.113.4:8000/r7-04-${c.name}-${++playSeq}/index.m3u8`;
        resolveBridgeEpisode
          .mockResolvedValueOnce({
            originalUrl: makeRef(`r7-04-${c.name}`),
            resolvedUrl: oldUrl,
            mediaType: 'hls',
            resolved: true,
            referer: 'https://203.0.113.4:8000/ref',
            mediaVersion: `v-old-${c.name}`,
          })
          .mockResolvedValueOnce(c.value);

        probePlaybackUrl.mockClear();
        probePlaybackUrl.mockResolvedValueOnce({
          status: 'failed',
          hasError: true,
          httpStatus: 403,
          mediaErrorKind: 'upstream-auth-refused',
          failureKind: 'manifest',
          mediaType: 'hls',
          resolvedUrl: oldUrl,
        });

        const res = await probeGET(
          makeReq(
            `/api/playback/probe?url=${encodeURIComponent(makeRef(`r7-04-${c.name}`))}&source=${SITE.key}`,
          ),
        );
        const body = await res.json();
        expectSafeRefreshFailure(body, oldUrl, `v-old-${c.name}`);
        expect(probePlaybackUrl).toHaveBeenCalledTimes(1);
      }
      expectCleanState();
    });

    it('R7-05: forced refresh throwing Promise rejection or aborting on deadline leaks nothing and does not retry', async () => {
      // Subcase A: unexpected Promise rejection from resolveBridgeEpisode
      const oldUrlA = `https://203.0.113.4:8000/r7-05-rej-${++playSeq}/index.m3u8`;
      resolveBridgeEpisode.mockClear();
      resolveBridgeEpisode
        .mockResolvedValueOnce({
          originalUrl: makeRef('r7-05-rej'),
          resolvedUrl: oldUrlA,
          mediaType: 'hls',
          resolved: true,
          referer: 'https://203.0.113.4:8000/ref',
          mediaVersion: 'v-old-rej',
        })
        .mockRejectedValueOnce(new Error('unexpected-refresh-boom'));

      probePlaybackUrl.mockResolvedValueOnce({
        status: 'failed',
        hasError: true,
        httpStatus: 403,
        mediaErrorKind: 'upstream-auth-refused',
        failureKind: 'manifest',
        mediaType: 'hls',
        resolvedUrl: oldUrlA,
      });

      const resA = await probeGET(
        makeReq(
          `/api/playback/probe?url=${encodeURIComponent(makeRef('r7-05-rej'))}&source=${SITE.key}`,
        ),
      );
      const bodyA = await resA.json();
      expectSafeRefreshFailure(bodyA, oldUrlA, 'v-old-rej');
      expect(resolveBridgeEpisode).toHaveBeenCalledTimes(2);
      expect(probePlaybackUrl).toHaveBeenCalledTimes(1);

      // Subcase B: request aborted / budget exhausted during forced refresh
      probePlaybackUrl.mockClear();
      bridgeApi.play.mockClear();
      const oldUrlB = `https://203.0.113.4:8000/r7-05-abort-${++playSeq}/index.m3u8`;
      const refreshStarted = deferred();
      const upstreamSettle = deferred();
      bridgeApi.play
        .mockResolvedValueOnce({
          type: 'hls',
          url: oldUrlB,
          headers: {},
          expiresAt: null,
        })
        .mockImplementationOnce(() => {
          refreshStarted.resolve();
          return upstreamSettle.promise;
        });

      probePlaybackUrl.mockResolvedValueOnce({
        status: 'failed',
        hasError: true,
        httpStatus: 403,
        mediaErrorKind: 'upstream-auth-refused',
        failureKind: 'manifest',
        mediaType: 'hls',
        resolvedUrl: oldUrlB,
      });

      const ac = new AbortController();
      getAuthInfoFromCookie.mockReturnValue({ username: 'alice' });
      const reqB = new NextRequest(
        `${ORIGIN}/api/playback/probe?url=${encodeURIComponent(makeRef('r7-05-abort'))}&source=${SITE.key}`,
        {
          headers: { host: 'decotv.example', 'x-forwarded-proto': 'https' },
          signal: ac.signal,
        },
      );
      const pB = probeGET(reqB);
      await refreshStarted.promise;
      ac.abort();
      const bodyB = await (await pB).json();
      expectSafeRefreshFailure(bodyB, oldUrlB);
      expect(bodyB.failureKind).toBe('timeout');
      expect(bridgeApi.play).toHaveBeenCalledTimes(2);
      expect(probePlaybackUrl).toHaveBeenCalledTimes(1);
      // Once the shared upstream play() settles, inFlight/pending must drain to 0.
      upstreamSettle.reject(new BridgeError('timeout', 'play'));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expectCleanState();
    });

    it('R7-06: forced refresh identity-mismatch and revision-mismatch preserve exact error codes and leak no old URL', async () => {
      for (const code of ['identity-mismatch', 'revision-mismatch']) {
        probePlaybackUrl.mockClear();
        const oldUrl = `https://203.0.113.4:8000/r7-06-${code}-${++playSeq}/index.m3u8`;
        bridgeApi.play
          .mockResolvedValueOnce({
            type: 'hls',
            url: oldUrl,
            headers: {},
            expiresAt: null,
          })
          .mockRejectedValueOnce(new BridgeError(code, 'play'));

        probePlaybackUrl.mockResolvedValueOnce({
          status: 'failed',
          hasError: true,
          httpStatus: 403,
          mediaErrorKind: 'upstream-auth-refused',
          failureKind: 'manifest',
          mediaType: 'hls',
          resolvedUrl: oldUrl,
        });

        const res = await probeGET(
          makeReq(
            `/api/playback/probe?url=${encodeURIComponent(makeRef(`r7-06-${code}`))}&source=${SITE.key}`,
          ),
        );
        const body = await res.json();
        expectSafeRefreshFailure(body, oldUrl);
        expect(body.bridgeCode).toBe(code);
        expect(probePlaybackUrl).toHaveBeenCalledTimes(1);
      }
      expectCleanState();
    });

    it('R7-07: user loses permission during forced refresh while upstream returns timeout -> safe denial with zero leak', async () => {
      const oldUrl = `https://203.0.113.4:8000/r7-07-old-${++playSeq}/index.m3u8`;
      const refreshGate = deferred();
      bridgeApi.play
        .mockResolvedValueOnce({
          type: 'hls',
          url: oldUrl,
          headers: { Referer: 'https://203.0.113.4:8000/r7-07-ref' },
          expiresAt: null,
        })
        .mockReturnValueOnce(refreshGate.promise);

      probePlaybackUrl.mockResolvedValueOnce({
        status: 'failed',
        hasError: true,
        httpStatus: 403,
        mediaErrorKind: 'upstream-auth-refused',
        failureKind: 'manifest',
        mediaType: 'hls',
        resolvedUrl: oldUrl,
      });

      const p = probeGET(
        makeReq(
          `/api/playback/probe?url=${encodeURIComponent(makeRef('r7-07'))}&source=${SITE.key}`,
        ),
      );
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      // Revoke user's access to SITE while refresh is in flight
      findApiSite.mockResolvedValue(undefined);
      refreshGate.reject(new BridgeError('timeout', 'play'));

      const body = await (await p).json();
      expectSafeRefreshFailure(body, oldUrl);
      expect(body.bridgeCode).toBe('not-approved');
      expect(probePlaybackUrl).toHaveBeenCalledTimes(1);
      expectCleanState();
    });

    it('R7-08: Referer HLS proxy URL, upstream URL, query signature, Referer, and old mediaVersion never leak on refresh failure', async () => {
      const secretSig = 'secret-sig-token-r708';
      const secretRef = 'https://203.0.113.4:8000/secret-referer-r708/';
      const oldUrl = `https://203.0.113.4:8000/r7-08-${++playSeq}/index.m3u8?token=${secretSig}`;
      bridgeApi.play
        .mockResolvedValueOnce({
          type: 'hls',
          url: oldUrl,
          headers: { Referer: secretRef },
          expiresAt: null,
        })
        .mockRejectedValueOnce(new BridgeError('unavailable', 'play'));

      // Confirm first probe actually received the signed proxy URL
      let capturedProbeTarget = '';
      probePlaybackUrl.mockImplementationOnce(async (targetUrl) => {
        capturedProbeTarget = targetUrl;
        return {
          status: 'failed',
          hasError: true,
          httpStatus: 403,
          mediaErrorKind: 'upstream-auth-refused',
          failureKind: 'manifest',
          mediaType: 'hls',
          resolvedUrl: targetUrl,
        };
      });

      const res = await probeGET(
        makeReq(
          `/api/playback/probe?url=${encodeURIComponent(makeRef('r7-08'))}&source=${SITE.key}`,
        ),
      );
      expect(capturedProbeTarget).toContain('/api/proxy/m3u8-filter');

      const body = await res.json();
      const serialized = JSON.stringify(body);
      expectSafeRefreshFailure(body, oldUrl);
      expect(serialized).not.toContain(secretSig);
      expect(serialized).not.toContain(secretRef);
      expect(serialized).not.toContain('m3u8-filter');
      expect(body.mediaVersion).toBeUndefined();
      expect(body.bridgeCode).toBe('unavailable');
      expectCleanState();
    });

    it('R7-09: normal forced refresh success returns new media URL, runs 2 probes total, and does not return old URL', async () => {
      const oldUrl = `https://203.0.113.4:8000/r7-09-old-${++playSeq}/index.m3u8`;
      const newUrl = `https://203.0.113.4:8000/r7-09-new-${++playSeq}/index.m3u8`;
      bridgeApi.play
        .mockResolvedValueOnce({
          type: 'hls',
          url: oldUrl,
          headers: {},
          expiresAt: null,
        })
        .mockResolvedValueOnce({
          type: 'hls',
          url: newUrl,
          headers: {},
          expiresAt: null,
        });

      probePlaybackUrl
        .mockResolvedValueOnce({
          status: 'failed',
          hasError: true,
          httpStatus: 403,
          mediaErrorKind: 'upstream-auth-refused',
          failureKind: 'manifest',
          mediaType: 'hls',
          resolvedUrl: oldUrl,
        })
        .mockResolvedValueOnce({
          status: 'ok',
          playable: true,
          hasError: false,
          quality: '1080p',
          loadSpeed: '6 MB/s',
          speedKBps: 6000,
          pingTime: 40,
          mediaType: 'hls',
          resolvedUrl: newUrl,
        });

      const res = await probeGET(
        makeReq(
          `/api/playback/probe?url=${encodeURIComponent(makeRef('r7-09'))}&source=${SITE.key}&adfilter=proxy`,
        ),
      );
      const body = await res.json();
      expect(body.status).toBe('ok');
      expect(body.hasError).toBe(false);
      expect(body.resolved).toBe(true);
      expect(expectSignedManifest(body).get('url')).toBe(newUrl);
      expect(JSON.stringify(body)).not.toContain(encodeURIComponent(oldUrl));
      expect(JSON.stringify(body)).not.toContain(oldUrl);
      expect(body.mediaVersion).toBeTruthy();
      expect(bridgeApi.play).toHaveBeenCalledTimes(2);
      expect(probePlaybackUrl).toHaveBeenCalledTimes(2);
      expectCleanState();
    });

    it('R7-10: batch refresh failures, timeouts, aborts, and successes leave zero leaked lifecycle state', async () => {
      const playCounts = new Map();
      const baseSeq = ++playSeq;
      bridgeApi.play.mockImplementation(async (params) => {
        const vid = params.videoId;
        const idx = Number(vid.replace('r7-10-', ''));
        const count = (playCounts.get(vid) || 0) + 1;
        playCounts.set(vid, count);
        if (count === 1) {
          return {
            type: 'hls',
            url: `https://203.0.113.4:8000/r7-10-old-${idx}-${baseSeq}/index.m3u8`,
            headers: {},
            expiresAt: null,
          };
        }
        const mode = idx % 4;
        if (mode === 0) throw new BridgeError('timeout', 'play');
        if (mode === 1) throw new BridgeError('unavailable', 'play');
        if (mode === 2) throw new BridgeError('expired', 'play');
        return {
          type: 'hls',
          url: `https://203.0.113.4:8000/r7-10-new-${idx}-${baseSeq}/index.m3u8`,
          headers: {},
          expiresAt: null,
        };
      });

      probePlaybackUrl.mockImplementation(async (targetUrl) => {
        if (targetUrl.includes('r7-10-old-')) {
          return {
            status: 'failed',
            hasError: true,
            httpStatus: 403,
            mediaErrorKind: 'upstream-auth-refused',
            failureKind: 'manifest',
            mediaType: 'hls',
            resolvedUrl: targetUrl,
          };
        }
        return {
          status: 'ok',
          playable: true,
          hasError: false,
          quality: '1080p',
          speedKBps: 5000,
          mediaType: 'hls',
          resolvedUrl: targetUrl,
        };
      });

      const tasks = [];
      for (let i = 0; i < 8; i++) {
        tasks.push(
          probeGET(
            makeReq(
              `/api/playback/probe?url=${encodeURIComponent(makeRef(`r7-10-${i}`))}&source=${SITE.key}`,
            ),
          ).then((r) => r.json()),
        );
      }

      const results = await Promise.all(tasks);
      for (let i = 0; i < results.length; i++) {
        if (i % 4 === 3) {
          expect(results[i].status).toBe('ok');
          expect(results[i].playbackUrl).toContain(`r7-10-new-${i}-`);
        } else {
          expectSafeRefreshFailure(results[i]);
        }
      }
      expectCleanState();
      expect(
        globalThis.decotvBridgePlaybackV2.entries.size,
      ).toBeLessThanOrEqual(2000);
      expect(
        globalThis.decotvBridgePlaybackV2.generation.size,
      ).toBeLessThanOrEqual(2000);
    });
  });
});
