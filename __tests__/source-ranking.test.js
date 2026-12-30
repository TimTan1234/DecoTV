/* global describe, expect, it */

const {
  comparePlaybackMetrics,
  getPlaybackEvidenceTier,
  getResolutionSpeedTier,
  getSufficientSpeedKBps,
  isPlayableFallbackResult,
  isVerifiedPlaybackResult,
} = require('../src/lib/player/source-ranking');

describe('playback source ranking', () => {
  const verified = {
    status: 'ok',
    hasError: false,
    pingTime: 900,
    startupTimeMs: 1700,
    speedKBps: 1100,
    playable: false,
  };

  it('prioritizes a retrieved media segment over a fast playlist-only response', () => {
    const playlistOnly = {
      status: 'partial',
      hasError: false,
      pingTime: 120,
    };

    expect(comparePlaybackMetrics(verified, playlistOnly)).toBeLessThan(0);
    expect(isVerifiedPlaybackResult(playlistOnly)).toBe(false);
  });

  it('prioritizes materially faster first-segment startup', () => {
    const delayed = {
      ...verified,
      startupTimeMs: 4300,
      speedKBps: 2400,
    };

    expect(comparePlaybackMetrics(verified, delayed)).toBeLessThan(0);
  });

  it('uses throughput when first-segment startup times are close', () => {
    const fasterTransfer = {
      ...verified,
      startupTimeMs: 1850,
      speedKBps: 2600,
    };

    expect(comparePlaybackMetrics(fasterTransfer, verified)).toBeLessThan(0);
    expect(getPlaybackEvidenceTier(fasterTransfer)).toBe(0);
  });

  it('allows playlist-level partial results as fallback candidates', () => {
    expect(
      isPlayableFallbackResult({
        status: 'partial',
        hasError: false,
        pingTime: 220,
        mediaType: 'hls',
        failureKind: 'fragment',
        playable: true,
      }),
    ).toBe(true);
  });

  it('does not use unresolved share pages as fallback candidates', () => {
    expect(
      isPlayableFallbackResult({
        status: 'partial',
        hasError: false,
        mediaType: 'page',
        failureKind: 'resolver',
      }),
    ).toBe(false);
  });

  it('does not use recoverable manifest failures as fallback candidates', () => {
    expect(
      isPlayableFallbackResult({
        status: 'partial',
        hasError: false,
        pingTime: 600,
        mediaType: 'hls',
        failureKind: 'manifest',
        playable: false,
      }),
    ).toBe(false);
  });

  describe('resolution-aware ranking', () => {
    const measured = (quality, speedKBps, extra = {}) => ({
      ...verified,
      quality,
      speedKBps,
      ...extra,
    });

    it('parses quality strings into sufficient speeds', () => {
      expect(getSufficientSpeedKBps(2160)).toBe(600);
      expect(getSufficientSpeedKBps(1080)).toBe(600);
      expect(getSufficientSpeedKBps(720)).toBe(350);
      expect(getSufficientSpeedKBps(0)).toBe(600);
    });

    it('assigns resolution/speed tiers', () => {
      expect(getResolutionSpeedTier(measured('1080p', 600))).toBe(1);
      expect(getResolutionSpeedTier(measured('4K', 900))).toBe(1);
      expect(getResolutionSpeedTier(measured('2K', 900))).toBe(1);
      expect(getResolutionSpeedTier(measured('720p', 350))).toBe(2);
      expect(getResolutionSpeedTier(measured('1080p', 599))).toBe(3);
      expect(getResolutionSpeedTier(measured('720p', 349))).toBe(4);
      expect(getResolutionSpeedTier(measured('480p', 5000))).toBe(4);
      expect(getResolutionSpeedTier(measured('SD', 5000))).toBe(4);
      expect(getResolutionSpeedTier(measured('未知', 5000))).toBe(4);
      expect(getResolutionSpeedTier(measured('1080p', 0))).toBe(4);
      expect(getResolutionSpeedTier(undefined)).toBe(4);
    });

    it('ranks fast 1080p ahead of fast 720p', () => {
      const hd = measured('1080p', 700, { startupTimeMs: 3000 });
      const mid = measured('720p', 5000, { startupTimeMs: 800 });
      expect(comparePlaybackMetrics(hd, mid)).toBeLessThan(0);
      expect(comparePlaybackMetrics(mid, hd)).toBeGreaterThan(0);
    });

    it('ranks fast 720p ahead of slow 1080p', () => {
      const mid = measured('720p', 400, { startupTimeMs: 3000 });
      const slowHd = measured('1080p', 500, { startupTimeMs: 800 });
      expect(comparePlaybackMetrics(mid, slowHd)).toBeLessThan(0);
    });

    it('ranks slow 1080p ahead of other resolutions', () => {
      const slowHd = measured('1080p', 400);
      const sd = measured('480p', 5000);
      expect(comparePlaybackMetrics(slowHd, sd)).toBeLessThan(0);
    });

    it('keeps startup/speed ordering within the same tier', () => {
      const a = measured('1080p', 700, { startupTimeMs: 1000 });
      const b = measured('1080p', 2000, { startupTimeMs: 4000 });
      expect(comparePlaybackMetrics(a, b)).toBeLessThan(0);
    });

    it('prefers verified HD over measured SD even when HD throughput is missing', () => {
      const unmeasuredHd = {
        status: 'ok',
        hasError: false,
        playable: true,
        pingTime: 100,
        quality: '1080p',
      };
      expect(
        comparePlaybackMetrics(measured('480p', 800), unmeasuredHd),
      ).toBeGreaterThan(0);
    });
  });
});

describe('自动换源', () => {
  const { rankBackupSources } = require('../src/lib/player/source-ranking');
  it('剔除缺集、同地址、缓存占位和本集失败的候选', () => {
    const names = ['current', 'missing', 'duplicate', 'cache', 'failed', 'ok'];
    const sources = names.map((source) => ({
      source,
      id: 'id',
      episodes: ['first', source],
    }));
    sources[1].episodes.pop();
    sources[2].episodes[1] = 'current';
    const results = new Map(
      names.map((name) => [
        name + '-id',
        { status: 'ok', playable: true, fromCache: name === 'cache' },
      ]),
    );
    expect(
      rankBackupSources(
        sources,
        results,
        1,
        'current-id',
        'current',
        new Set(['failed-id-1']),
      ),
    ).toEqual([sources[5]]);
  });
  it('按实际声明的码率留出带宽余量', () => {
    expect(
      getResolutionSpeedTier({
        quality: '1080p',
        speedKBps: 800,
        bandwidthBps: 8000000,
      }),
    ).toBe(3);
    expect(
      getResolutionSpeedTier({
        quality: '1080p',
        speedKBps: 800,
        bandwidthBps: 4000000,
      }),
    ).toBe(1);
  });
});

it('prefers primary TVBox for comparable streams without sacrificing sustained playback', () => {
  const main = { source: 'bridge_0000000000000001', bridge_supplement: false };
  const extra = { source: 'bridge_0000000000000002', bridge_supplement: true };
  const good = {
    status: 'ok',
    playable: true,
    quality: '1080p',
    speedKBps: 1200,
    startupTimeMs: 1350,
  };
  expect(
    comparePlaybackMetrics(good, { ...good, speedKBps: 1500 }, main, extra),
  ).toBeLessThan(0);
  expect(comparePlaybackMetrics(good, good, { source: 'cms' }, extra)).toBe(0);
  expect(
    comparePlaybackMetrics({ ...good, speedKBps: 100 }, good, main, extra),
  ).toBeGreaterThan(0);
  expect(
    comparePlaybackMetrics({ ...good, startupTimeMs: 3900 }, good, main, extra),
  ).toBeGreaterThan(0);
});
