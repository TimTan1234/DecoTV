/* global describe, expect, it, jest */

const {
  describeHlsError,
  findUnsupportedHlsVideoCodec,
} = require('../src/lib/player/hls-config');
const { mapResumePosition } = require('../src/lib/player/episode-match');
const { rankBackupSources } = require('../src/lib/player/source-ranking');
const { buildMediaFingerprint } = require('../src/lib/playback-probe');
const { PlaybackRuntime } = require('../src/lib/playback-runtime');

describe('findUnsupportedHlsVideoCodec', () => {
  it('only reports a codec when no level can be decoded', () => {
    window.MediaSource = {
      isTypeSupported: (mime) => /codecs="avc1\.[0-9a-f]{6}"/i.test(mime),
    };
    try {
      const hevc = { videoCodec: 'hvc1.1.6.L93.B0' };
      const avc = { videoCodec: 'avc1.64001f' };
      expect(findUnsupportedHlsVideoCodec([hevc, avc])).toBeNull();
      expect(findUnsupportedHlsVideoCodec([hevc])).toBe('hvc1.1.6.L93.B0');
      expect(findUnsupportedHlsVideoCodec([{}, hevc])).toBe('hvc1.1.6.L93.B0');
      expect(findUnsupportedHlsVideoCodec([{}])).toBeNull();
    } finally {
      delete window.MediaSource;
    }
  });
});

describe('describeHlsError', () => {
  it('separates slow networks, timeouts, codecs and dead APIs', () => {
    expect(describeHlsError('fragLoadTimeOut')).toMatchObject({
      kind: 'timeout',
      slow: true,
      failFast: false,
    });
    expect(describeHlsError('manifestLoadTimeOut')).toMatchObject({
      kind: 'timeout',
      slow: false,
      failFast: true,
    });
    expect(describeHlsError('manifestLoadError')).toMatchObject({
      kind: 'manifest',
      failFast: true,
    });
    expect(describeHlsError('bufferAddCodecError').kind).toBe('media');
    expect(describeHlsError('manifestIncompatibleCodecsError').kind).toBe(
      'media',
    );
    expect(describeHlsError('fragLoadError')).toMatchObject({
      kind: 'fragment',
      slow: false,
    });
    expect(describeHlsError('fragParsingError').kind).toBe('media');
  });
});

describe('mapResumePosition', () => {
  it('never skips content when versions differ in length', () => {
    expect(mapResumePosition(1200, 2700, 2701)).toBe(1200);
    expect(mapResumePosition(1200, 2700, 2790)).toBe(1200);
    expect(mapResumePosition(1200, 2700, 2640)).toBe(1140);
    expect(mapResumePosition(30, 2700, 2600)).toBe(0);
    expect(mapResumePosition(1200, undefined, 2600)).toBe(1200);
  });
});

describe('rankBackupSources', () => {
  const make = (name) => ({ source: name, id: 'id', episodes: [name] });

  it('falls back to timed-out and untested sources instead of none', () => {
    const sources = ['current', 'timeout', 'untested', 'broken'].map(make);
    const results = new Map([
      ['timeout-id', { status: 'partial', failureKind: 'timeout' }],
      ['broken-id', { status: 'failed', hasError: true }],
    ]);
    expect(
      rankBackupSources(sources, results, 0, 'current-id', 'current', new Set())
        .map((item) => item.source)
        .sort(),
    ).toEqual(['timeout', 'untested']);
  });

  it('prefers verified sources over retryable ones', () => {
    const sources = ['current', 'timeout', 'ok'].map(make);
    const results = new Map([
      ['timeout-id', { status: 'partial', failureKind: 'timeout' }],
      ['ok-id', { status: 'ok', playable: true }],
    ]);
    expect(
      rankBackupSources(
        sources,
        results,
        0,
        'current-id',
        'current',
        new Set(),
      ),
    ).toEqual([sources[2]]);
  });

  it('skips lines on the same server as the current one and keeps one per server', () => {
    const sources = ['current', 'same', 'a', 'b'].map(make);
    const ok = (fingerprint) => ({
      status: 'ok',
      playable: true,
      mediaFingerprint: fingerprint,
    });
    const results = new Map([
      [
        'current-id',
        { status: 'failed', hasError: true, mediaFingerprint: 'x' },
      ],
      ['same-id', ok('x')],
      ['a-id', ok('y')],
      ['b-id', ok('y')],
    ]);
    expect(
      rankBackupSources(
        sources,
        results,
        0,
        'current-id',
        'current',
        new Set(),
      ),
    ).toHaveLength(1);
  });
});

describe('buildMediaFingerprint', () => {
  it('uses the upstream host behind the proxy', () => {
    const direct = buildMediaFingerprint({
      durationSeconds: 2700.4,
      firstSegmentUrl: 'https://cdn.example.com/a/0.ts',
      segmentCount: 540,
    });
    const proxied = buildMediaFingerprint({
      durationSeconds: 2700.2,
      firstSegmentUrl:
        'https://tv.local/api/proxy/m3u8-asset?url=https%3A%2F%2Fcdn.example.com%2Fa%2F0.ts',
      segmentCount: 540,
    });
    expect(direct).toMatch(/^cdn\.example\.com\|[0-9a-f]{24}\|2700\|540$/);
    const fingerprint = (firstSegmentUrl) =>
      buildMediaFingerprint({
        durationSeconds: 2700.4,
        firstSegmentUrl,
        segmentCount: 540,
      });
    expect(fingerprint('https://cdn.example.com/a/0.ts?token=renewed')).toBe(
      direct,
    );
    expect(fingerprint('https://cdn.example.com/b/0.ts')).not.toBe(direct);
    expect(proxied).toBe(direct);
    expect(
      buildMediaFingerprint({
        firstSegmentUrl: 'https://x/0.ts',
        segmentCount: 1,
      }),
    ).toBeUndefined();
  });
});

describe('PlaybackRuntime queue', () => {
  it('gives a queued probe its full network budget', async () => {
    jest.useFakeTimers();
    try {
      const runtime = new PlaybackRuntime();
      const release = [];
      const block = () => new Promise((resolve) => release.push(resolve));
      for (const key of ['a', 'b', 'c']) runtime.probe(key, true, 5000, block);
      const budgets = [];
      const queued = runtime.probe(
        'd',
        true,
        5000,
        async (timeoutMs) => {
          budgets.push(timeoutMs);
          return { status: 'ok' };
        },
        false,
        4000,
      );
      await jest.advanceTimersByTimeAsync(3000);
      release[0]({ status: 'ok' });
      await queued;
      expect(budgets).toEqual([5000]);
    } finally {
      jest.useRealTimers();
    }
  });
});
