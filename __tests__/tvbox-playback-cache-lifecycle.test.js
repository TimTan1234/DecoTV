/** @jest-environment node */

jest.mock('@/lib/search-expansion', () => {
  const actual = jest.requireActual('@/lib/search-expansion');
  return {
    ...actual,
    findApiSite: jest.fn(),
  };
});

jest.mock('@/lib/tvbox/bridge-client', () => {
  const actual = jest.requireActual('@/lib/tvbox/bridge-client');
  return {
    ...actual,
    bridgeApi: {
      ...actual.bridgeApi,
      play: jest.fn(),
    },
  };
});

const { findApiSite } = require('@/lib/search-expansion');
const { bridgeApi, BridgeError } = require('@/lib/tvbox/bridge-client');
const {
  bridgeEpisodeReference,
} = require('@/lib/tvbox/source-adapters');
const {
  forgetBridgeMedia,
  resolveBridgeEpisode,
} = require('@/lib/tvbox/playback-cache');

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
const SITE_B = {
  key: 'bridge_fedcba9876543210',
  name: 'Bridge Other',
  api: 'bridge://other',
  bridgeSourceId: 'other',
  bridgeRevision: 1,
  bridgeIdentity: 'sha256:' + 'a'.repeat(64),
  bridgeAuto: true,
};

function makeRef(videoId, episodeId = 'ep-1', site = SITE) {
  return `${ORIGIN}${bridgeEpisodeReference(site, videoId, 'line-1', episodeId)}`;
}

function resetCacheState() {
  forgetBridgeMedia();
  const state = globalThis.decotvBridgePlaybackV2;
  if (state) {
    state.entries.clear();
    state.pending.clear();
    state.refreshPending.clear();
    state.generation.clear();
    state.inFlight?.clear();
  }
}

describe('TVBox playback-cache lifecycle, revocation & bounds (P1-B03 & P2-B01)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetCacheState();
    findApiSite.mockImplementation(async (sourceKey) => {
      if (sourceKey === SITE.key) return SITE;
      if (sourceKey === SITE_B.key) return SITE_B;
      return undefined;
    });
  });

  // -------------------------------------------------------------------------
  // P2-B01: Bounded entries & generation Map cleanup
  // -------------------------------------------------------------------------

  it('caps entries at 2000 and prunes generation Map alongside evicted keys (2150 distinct keys)', async () => {
    let seq = 0;
    bridgeApi.play.mockImplementation(async () => ({
      type: 'hls',
      url: `https://203.0.113.4:8000/v/${++seq}/index.m3u8`,
      headers: {},
      expiresAt: null,
    }));

    const TOTAL = 2150;
    for (let i = 0; i < TOTAL; i += 1) {
      const ref = makeRef(`vid-${i}`);
      const res = await resolveBridgeEpisode(ref, {
        username: 'alice',
        origin: ORIGIN,
      });
      expect(res.resolved).toBe(true);
    }

    const state = globalThis.decotvBridgePlaybackV2;
    expect(state.entries.size).toBeLessThanOrEqual(2000);
    expect(state.generation.size).toBeLessThanOrEqual(2000);
    expect(state.generation.size).toBeLessThanOrEqual(state.entries.size);
    expect(state.pending.size).toBe(0);
    expect(state.refreshPending.size).toBe(0);
    expect(state.inFlight.size).toBe(0);
  });

  it('stays strictly bounded at 10000 distinct keys with zero leaked auxiliary entries', async () => {
    let seq = 0;
    bridgeApi.play.mockImplementation(async () => ({
      type: 'hls',
      url: `https://203.0.113.4:8000/tenk/${++seq}/index.m3u8`,
      headers: {},
      expiresAt: null,
    }));

    const TOTAL = 10000;
    for (let i = 0; i < TOTAL; i += 1) {
      const ref = makeRef(`tenk-${i}`);
      const res = await resolveBridgeEpisode(ref, {
        username: 'alice',
        origin: ORIGIN,
      });
      expect(res.resolved).toBe(true);
    }

    const state = globalThis.decotvBridgePlaybackV2;
    expect(state.entries.size).toBeLessThanOrEqual(2000);
    expect(state.generation.size).toBeLessThanOrEqual(2000);
    expect(state.pending.size).toBe(0);
    expect(state.refreshPending.size).toBe(0);
    expect(state.inFlight.size).toBe(0);
  });

  it('releases generation keys immediately after mass failed requests that never enter entries', async () => {
    bridgeApi.play.mockRejectedValue(new BridgeError('timeout', 'play'));
    for (let i = 0; i < 300; i += 1) {
      const res = await resolveBridgeEpisode(makeRef(`fail-${i}`), {
        username: 'alice',
        origin: ORIGIN,
      });
      expect(res.resolved).toBe(false);
    }
    const state = globalThis.decotvBridgePlaybackV2;
    expect(state.entries.size).toBe(0);
    expect(state.generation.size).toBe(0);
    expect(state.pending.size).toBe(0);
    expect(state.refreshPending.size).toBe(0);
    expect(state.inFlight.size).toBe(0);
  });

  it('cleans up refreshPending, generation, and does not restore evicted bad entry on refresh failure', async () => {
    bridgeApi.play.mockResolvedValueOnce({
      type: 'hls',
      url: 'https://203.0.113.4:8000/v1/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const ref = makeRef('vid-refresh-fail');
    const first = await resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
    });
    expect(first.resolved).toBe(true);

    bridgeApi.play.mockRejectedValueOnce(new BridgeError('timeout', 'play'));
    const failed = await resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
      refresh: true,
      failedVersion: first.mediaVersion,
    });
    expect(failed.resolved).toBe(false);

    const state = globalThis.decotvBridgePlaybackV2;
    expect(state.refreshPending.size).toBe(0);
    expect(state.pending.size).toBe(0);
    expect(state.entries.size).toBe(0);
    expect(state.generation.size).toBe(0);
    expect(state.inFlight.size).toBe(0);
  });

  it('handles mass expired re-resolutions and caller cancellations without leaking maps', async () => {
    jest.useFakeTimers();
    try {
      let seq = 0;
      bridgeApi.play.mockImplementation(async () => ({
        type: 'hls',
        url: `https://203.0.113.4:8000/exp/${++seq}/index.m3u8`,
        headers: {},
        expiresAt: new Date(Date.now() + 40_000).toISOString(),
      }));

      for (let i = 0; i < 150; i += 1) {
        const res = await resolveBridgeEpisode(makeRef(`exp-${i}`), {
          username: 'alice',
          origin: ORIGIN,
        });
        expect(res.resolved).toBe(true);
      }
      jest.advanceTimersByTime(20_000);
      // Re-resolve expired entries and abort a batch of callers
      for (let i = 0; i < 150; i += 1) {
        const ac = new AbortController();
        const p = resolveBridgeEpisode(makeRef(`exp-${i}`), {
          username: 'alice',
          origin: ORIGIN,
          signal: ac.signal,
        });
        if (i % 3 === 0) {
          ac.abort(new Error('cancelled'));
          await expect(p).rejects.toThrow('cancelled');
        } else {
          const res = await p;
          expect(res.resolved).toBe(true);
        }
      }
      await Promise.resolve();
      const state = globalThis.decotvBridgePlaybackV2;
      expect(state.entries.size).toBe(150);
      expect(state.generation.size).toBe(150);
      expect(state.pending.size).toBe(0);
      expect(state.refreshPending.size).toBe(0);
      expect(state.inFlight.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('preserves an in-flight refresh when capacity eviction runs concurrently', async () => {
    let seq = 0;
    bridgeApi.play.mockImplementation(async () => ({
      type: 'hls',
      url: `https://203.0.113.4:8000/cap/${++seq}/index.m3u8`,
      headers: {},
      expiresAt: null,
    }));

    const hotRef = makeRef('hot-0');
    const first = await resolveBridgeEpisode(hotRef, {
      username: 'alice',
      origin: ORIGIN,
    });
    expect(first.resolved).toBe(true);

    let releaseHotRefresh;
    bridgeApi.play.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseHotRefresh = () =>
            resolve({
              type: 'hls',
              url: 'https://203.0.113.4:8000/cap/hot-v2/index.m3u8',
              headers: {},
              expiresAt: null,
            });
        }),
    );
    const refreshPromise = resolveBridgeEpisode(hotRef, {
      username: 'alice',
      origin: ORIGIN,
      refresh: true,
      failedVersion: first.mediaVersion,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Fill cache past MAX_ENTRIES while hot-0 refresh is still in flight
    for (let i = 1; i <= 2020; i += 1) {
      const res = await resolveBridgeEpisode(makeRef(`fill-${i}`), {
        username: 'alice',
        origin: ORIGIN,
      });
      expect(res.resolved).toBe(true);
    }

    releaseHotRefresh();
    const refreshed = await refreshPromise;
    expect(refreshed.resolved).toBe(true);
    expect(refreshed.resolvedUrl).toContain('hot-v2');

    const state = globalThis.decotvBridgePlaybackV2;
    expect(state.entries.size).toBeLessThanOrEqual(2000);
    expect(state.generation.size).toBeLessThanOrEqual(2000);
    expect(state.pending.size).toBe(0);
    expect(state.refreshPending.size).toBe(0);
    expect(state.inFlight.size).toBe(0);
  });

  // -------------------------------------------------------------------------
  // P1-B03: Revocation invalidates in-flight normal & refresh requests
  // -------------------------------------------------------------------------

  it('rejects and prevents cache write-back for an in-flight normal resolve revoked via forgetBridgeMedia()', async () => {
    let releasePlay;
    bridgeApi.play.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePlay = () =>
            resolve({
              type: 'hls',
              url: 'https://203.0.113.4:8000/late-after-revoke/index.m3u8',
              headers: {},
              expiresAt: null,
            });
        }),
    );

    const ref = makeRef('vid-inflight-revoke');
    const pendingPromise = resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Revoke approval while request is still in flight
    forgetBridgeMedia();
    findApiSite.mockResolvedValue(undefined);

    releasePlay();
    const res = await pendingPromise;
    expect(res.resolved).toBe(false);
    expect(res.bridgeCode).toBe('not-approved');

    const state = globalThis.decotvBridgePlaybackV2;
    expect(state.entries.size).toBe(0);
    expect(state.pending.size).toBe(0);
    expect(state.refreshPending.size).toBe(0);
    expect(state.generation.size).toBe(0);
    expect(state.inFlight.size).toBe(0);
  });

  it('rejects and prevents cache write-back for an in-flight forced refresh revoked via forgetBridgeMedia()', async () => {
    bridgeApi.play.mockResolvedValueOnce({
      type: 'hls',
      url: 'https://203.0.113.4:8000/refresh-v1/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const ref = makeRef('vid-inflight-refresh-revoke');
    const first = await resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
    });
    expect(first.resolved).toBe(true);

    let releaseRefresh;
    bridgeApi.play.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseRefresh = () =>
            resolve({
              type: 'hls',
              url: 'https://203.0.113.4:8000/refresh-v2/index.m3u8',
              headers: {},
              expiresAt: null,
            });
        }),
    );
    const refreshPromise = resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
      refresh: true,
      failedVersion: first.mediaVersion,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Revoke while forced refresh is in flight
    forgetBridgeMedia(new Set([SITE_B.key]));
    releaseRefresh();
    const res = await refreshPromise;
    expect(res.resolved).toBe(false);
    expect(res.bridgeCode).toBe('not-approved');

    const state = globalThis.decotvBridgePlaybackV2;
    expect(state.entries.size).toBe(0);
    expect(state.pending.size).toBe(0);
    expect(state.refreshPending.size).toBe(0);
    expect(state.generation.size).toBe(0);
    expect(state.inFlight.size).toBe(0);
  });

  it('revoking site A invalidates all users on site A while leaving site B intact', async () => {
    const resolvers = [];
    bridgeApi.play.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const refA = makeRef('shared-a', 'ep-1', SITE);
    const refB = makeRef('shared-b', 'ep-1', SITE_B);
    const pAliceA = resolveBridgeEpisode(refA, { username: 'alice', origin: ORIGIN });
    const pBobA = resolveBridgeEpisode(refA, { username: 'bob', origin: ORIGIN });
    const pAliceB = resolveBridgeEpisode(refB, { username: 'alice', origin: ORIGIN });
    await Promise.resolve();
    await Promise.resolve();
    expect(resolvers).toHaveLength(3);

    // Revoke SITE only; keep SITE_B
    forgetBridgeMedia(new Set([SITE_B.key]));

    resolvers[0]({ type: 'hls', url: 'https://203.0.113.4:8000/a1/index.m3u8', headers: {}, expiresAt: null });
    resolvers[1]({ type: 'hls', url: 'https://203.0.113.4:8000/a2/index.m3u8', headers: {}, expiresAt: null });
    resolvers[2]({ type: 'hls', url: 'https://203.0.113.4:8000/b1/index.m3u8', headers: {}, expiresAt: null });

    const [resAliceA, resBobA, resAliceB] = await Promise.all([pAliceA, pBobA, pAliceB]);
    expect(resAliceA.resolved).toBe(false);
    expect(resAliceA.bridgeCode).toBe('not-approved');
    expect(resBobA.resolved).toBe(false);
    expect(resBobA.bridgeCode).toBe('not-approved');
    expect(resAliceB.resolved).toBe(true);
    expect(resAliceB.resolvedUrl).toContain('/b1/');

    const state = globalThis.decotvBridgePlaybackV2;
    expect(state.entries.size).toBe(1);
    expect(state.generation.size).toBe(1);
    expect(state.pending.size).toBe(0);
    expect(state.inFlight.size).toBe(0);
  });

  it('handles revoke followed immediately by re-approve without old request overwriting or deleting new pending', async () => {
    const resolvers = [];
    bridgeApi.play.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const ref = makeRef('reapprove-vid');
    // Old approval cycle request
    const oldPromise = resolveBridgeEpisode(ref, { username: 'alice', origin: ORIGIN });
    await Promise.resolve();
    await Promise.resolve();
    expect(resolvers).toHaveLength(1);

    // Revoke and immediately re-approve the same site
    forgetBridgeMedia(new Set());

    // New approval cycle request starts BEFORE old request resolves
    const newPromise = resolveBridgeEpisode(ref, { username: 'alice', origin: ORIGIN });
    await Promise.resolve();
    await Promise.resolve();
    expect(resolvers).toHaveLength(2);

    // Case 1: Old request completes BEFORE new request -> must NOT delete new pending!
    resolvers[0]({
      type: 'hls',
      url: 'https://203.0.113.4:8000/old-cycle/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const oldRes = await oldPromise;
    expect(oldRes.resolved).toBe(false);
    expect(oldRes.bridgeCode).toBe('not-approved');

    const stateMid = globalThis.decotvBridgePlaybackV2;
    expect(stateMid.entries.size).toBe(0);
    expect(stateMid.pending.size).toBe(1);

    // Now new request completes -> writes new URL into entries
    resolvers[1]({
      type: 'hls',
      url: 'https://203.0.113.4:8000/new-cycle/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const newRes = await newPromise;
    expect(newRes.resolved).toBe(true);
    expect(newRes.resolvedUrl).toContain('/new-cycle/');
    expect(globalThis.decotvBridgePlaybackV2.entries.size).toBe(1);

    // Case 2: Old request completes AFTER new request already wrote to entries
    const resolvers2 = [];
    bridgeApi.play.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers2.push(resolve);
        }),
    );
    const ref2 = makeRef('reapprove-late-old');
    const oldP2 = resolveBridgeEpisode(ref2, { username: 'alice', origin: ORIGIN });
    await Promise.resolve();
    await Promise.resolve();
    forgetBridgeMedia(new Set());
    const newP2 = resolveBridgeEpisode(ref2, { username: 'alice', origin: ORIGIN });
    await Promise.resolve();
    await Promise.resolve();

    resolvers2[1]({
      type: 'hls',
      url: 'https://203.0.113.4:8000/new-first/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const newRes2 = await newP2;
    expect(newRes2.resolved).toBe(true);

    resolvers2[0]({
      type: 'hls',
      url: 'https://203.0.113.4:8000/old-late/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const oldRes2 = await oldP2;
    expect(oldRes2.resolved).toBe(false);
    expect(oldRes2.bridgeCode).toBe('not-approved');

    // Subsequent cache hit must return new-first, never old-late
    const cached = await resolveBridgeEpisode(ref2, { username: 'alice', origin: ORIGIN });
    expect(cached.resolved).toBe(true);
    expect(cached.resolvedUrl).toContain('/new-first/');
  });

  it('invalidates old-identity in-flight requests when plugin identity changes', async () => {
    let releaseOld;
    bridgeApi.play.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseOld = () =>
            resolve({
              type: 'hls',
              url: 'https://203.0.113.4:8000/old-id/index.m3u8',
              headers: {},
              expiresAt: null,
            });
        }),
    );

    const ref = makeRef('vid-id-change');
    const oldP = resolveBridgeEpisode(ref, { username: 'alice', origin: ORIGIN });
    await Promise.resolve();
    await Promise.resolve();

    // Admin re-approves same site key under new plugin identity/revision
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: 2,
      identity: 'sha256:' + 'b'.repeat(64),
    });

    releaseOld();
    const res = await oldP;
    expect(res.resolved).toBe(false);
    expect(res.bridgeCode).toBe('not-approved');
    expect(globalThis.decotvBridgePlaybackV2.entries.size).toBe(0);
    expect(globalThis.decotvBridgePlaybackV2.generation.size).toBe(0);
  });

  it('keeps manual playback intact when only autoRecovery is disabled, while rejecting auto=true', async () => {
    bridgeApi.play.mockResolvedValue({
      type: 'hls',
      url: 'https://203.0.113.4:8000/manual-ok/index.m3u8',
      headers: {},
      expiresAt: null,
    });
    const manualOnlySite = { ...SITE, bridgeAuto: false };
    findApiSite.mockResolvedValue(manualOnlySite);

    // Disabling autoRecovery keeps site.key in `keep`
    forgetBridgeMedia(new Set([SITE.key]), {
      revision: SITE.bridgeRevision,
      identity: SITE.bridgeIdentity,
    });

    const ref = makeRef('vid-manual-only', 'ep-1', manualOnlySite);
    const autoRes = await resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
      auto: true,
    });
    expect(autoRes.resolved).toBe(false);
    expect(autoRes.bridgeCode).toBe('auto-not-allowed');

    const manualRes = await resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
      auto: false,
    });
    expect(manualRes.resolved).toBe(true);
    expect(manualRes.resolvedUrl).toContain('/manual-ok/');
  });

  it('does not cancel a shared in-flight request for other callers when one caller aborts', async () => {
    let release;
    bridgeApi.play.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              type: 'hls',
              url: 'https://203.0.113.4:8000/shared/index.m3u8',
              headers: {},
              expiresAt: null,
            });
        }),
    );

    const ref = makeRef('vid-shared-cancel');
    const ac1 = new AbortController();
    const p1 = resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
      signal: ac1.signal,
    });
    const p2 = resolveBridgeEpisode(ref, {
      username: 'alice',
      origin: ORIGIN,
    });
    await Promise.resolve();
    await Promise.resolve();

    ac1.abort(new Error('caller-1-cancelled'));
    await expect(p1).rejects.toThrow('caller-1-cancelled');

    release();
    const res2 = await p2;
    expect(res2.resolved).toBe(true);
    expect(res2.resolvedUrl).toContain('/shared/');
    expect(bridgeApi.play).toHaveBeenCalledTimes(1);
  });

  it('isolates cache entries across users and plugin identities', async () => {
    let seq = 0;
    bridgeApi.play.mockImplementation(async () => ({
      type: 'hls',
      url: `https://203.0.113.4:8000/iso/${++seq}/index.m3u8`,
      headers: {},
      expiresAt: null,
    }));

    const refA = makeRef('vid-iso', 'ep-1', SITE);
    const resAlice = await resolveBridgeEpisode(refA, {
      username: 'alice',
      origin: ORIGIN,
    });
    const resBob = await resolveBridgeEpisode(refA, {
      username: 'bob',
      origin: ORIGIN,
    });
    expect(resAlice.resolvedUrl).not.toBe(resBob.resolvedUrl);

    const siteV2 = {
      ...SITE,
      bridgeIdentity: 'sha256:' + 'b'.repeat(64),
    };
    findApiSite.mockResolvedValue(siteV2);
    const staleRes = await resolveBridgeEpisode(refA, {
      username: 'alice',
      origin: ORIGIN,
    });
    expect(staleRes.resolved).toBe(false);
    expect(staleRes.bridgeCode).toBe('reference-stale');
  });
});
