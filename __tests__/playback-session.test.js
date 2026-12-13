/* global describe, expect, it */

const {
  PLAYBACK_SEARCH_DEFAULTS,
  PlaybackProbeQueue,
  dedupeSearchSites,
  playbackSessionKey,
  shouldPauseSourceSearch,
  shouldSearchMoreSources,
  takeSearchBatch,
} = require('../src/lib/player/playback-session');

describe('playback session scheduling', () => {
  it('keeps episode identity stable and distinct', () => {
    expect(
      playbackSessionKey({ title: ' 古乐风华录 ', year: '2024', episode: 1 }),
    ).toBe('古乐风华录|2024||1');
    expect(
      playbackSessionKey({ title: '古乐风华录', year: '2024', episode: 2 }),
    ).not.toBe('古乐风华录|2024||1');
  });

  it('continues searching when the current line is playable but backups are missing', () => {
    expect(
      shouldSearchMoreSources({
        hasCurrent: true,
        sustainableLines: 1,
        reliableBackups: 0,
        searchExhausted: false,
      }),
    ).toBe(true);
    expect(
      shouldSearchMoreSources({
        hasCurrent: true,
        sustainableLines: 1,
        reliableBackups: 2,
        searchExhausted: false,
      }),
    ).toBe(false);
  });

  it('deduplicates normalized API addresses and enforces bounded batches', () => {
    const sites = dedupeSearchSites([
      { key: 'a', api: 'https://x.example/' },
      { key: 'b', api: 'https://x.example' },
      { key: 'c', api: 'https://y.example' },
    ]);
    expect(sites.map((site) => site.key)).toEqual(['a', 'c']);
    expect(takeSearchBatch(Array.from({ length: 100 }), 0)).toHaveLength(
      PLAYBACK_SEARCH_DEFAULTS.batchSites,
    );
    expect(PLAYBACK_SEARCH_DEFAULTS.maxSites).toBeGreaterThanOrEqual(40);
  });

  it('pauses automatic search after one current line and two independent backups', () => {
    expect(
      shouldPauseSourceSearch({
        sustainableCurrent: true,
        reliableBackups: 2,
        manual: false,
      }),
    ).toBe(true);
    expect(
      shouldPauseSourceSearch({
        sustainableCurrent: true,
        reliableBackups: 1,
        manual: false,
      }),
    ).toBe(false);
    expect(
      shouldPauseSourceSearch({
        sustainableCurrent: true,
        reliableBackups: 2,
        manual: true,
      }),
    ).toBe(false);
  });

  it('uses one persistent queue and never exceeds two probes after 20 appends', async () => {
    const queue = new PlaybackProbeQueue(2);
    let running = 0;
    let peak = 0;
    let completed = 0;
    queue.setWorker(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running -= 1;
      completed += 1;
    });
    for (let index = 0; index < 20; index += 1) {
      queue.enqueue([{ key: `source-${index}`, value: index }]);
    }
    await queue.waitForIdle();
    expect(completed).toBe(20);
    expect(peak).toBeLessThanOrEqual(2);
    expect(queue.runningCount).toBe(0);
  });

  it('cancels old generation work when the episode session changes', async () => {
    const queue = new PlaybackProbeQueue(1);
    const completed = [];
    queue.setWorker(async (value, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (!signal.aborted) completed.push(value);
    });
    queue.enqueue([{ key: 'episode-1', value: 'old' }]);
    const nextGeneration = queue.getGeneration() + 1;
    queue.cancelAll();
    queue.enqueue([{ key: 'episode-2', value: 'new' }], nextGeneration);
    await queue.waitForIdle();
    expect(completed).toEqual(['new']);
  });
});
