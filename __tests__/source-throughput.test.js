/* global describe, expect, it, beforeEach */

const {
  applyThroughputHistory,
  getSourceThroughput,
  recordSourceThroughput,
} = require('../src/lib/player/source-throughput');
const { pickNextHlsUri } = require('../src/lib/player/browser-probe');

describe('source throughput history', () => {
  beforeEach(() => localStorage.clear());

  it('needs three real fragments before it is trusted', () => {
    recordSourceThroughput('a', 50 * 1024, 100, 1000);
    expect(getSourceThroughput('a', 1000)).toBeUndefined();
    for (const at of [1000, 2000, 3000]) {
      recordSourceThroughput('a', 512 * 1024, 2000, at);
    }
    expect(getSourceThroughput('a', 3000)).toBeCloseTo(256);
    expect(getSourceThroughput('a', 3000 + 3 * 86400000)).toBeUndefined();
  });

  it('caps a fast probe sample by slow real playback', () => {
    for (const at of [1, 2, 3])
      recordSourceThroughput('slow', 200 * 1024, 1000, at);
    expect(
      applyThroughputHistory({ speedKBps: 2000 }, 'slow', 3).speedKBps,
    ).toBe(200);
    expect(
      applyThroughputHistory({ speedKBps: 100 }, 'slow', 3).speedKBps,
    ).toBe(100);
    expect(
      applyThroughputHistory({ speedKBps: 2000 }, 'new', 3).speedKBps,
    ).toBe(2000);
  });
});

describe('pickNextHlsUri', () => {
  it('follows the highest variant, then the first segment', () => {
    const master =
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\nlow/index.m3u8\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080\nhd/index.m3u8\n';
    expect(pickNextHlsUri(master, 'https://cdn.test/a/index.m3u8')).toEqual({
      variant: 'https://cdn.test/a/hd/index.m3u8',
    });
    const media = '#EXTM3U\n#EXTINF:4,\n0001.ts\n#EXTINF:4,\n0002.ts\n';
    expect(pickNextHlsUri(media, 'https://cdn.test/a/hd/index.m3u8')).toEqual({
      segment: 'https://cdn.test/a/hd/0001.ts',
    });
  });
});
