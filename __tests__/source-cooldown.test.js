/* global beforeEach, describe, expect, it */

const {
  clearSourceFailure,
  isSourceCoolingDown,
  recordSourceFailure,
  sortSourcesWithCooldown,
} = require('../src/lib/player/source-cooldown');

describe('source-cooldown', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it('demotes failed sources during cooldown and restores after expiry or success', () => {
    const t0 = 1_000_000;
    recordSourceFailure('bad_src', 60_000, t0);

    expect(isSourceCoolingDown('bad_src', t0 + 10_000)).toBe(true);
    expect(isSourceCoolingDown('bad_src', t0 + 61_000)).toBe(false);

    const list = [
      { source: 'bad_src', id: '1' },
      { source: 'good_a', id: '2' },
      { source: 'good_b', id: '3' },
    ];
    expect(
      sortSourcesWithCooldown(list, t0 + 10_000).map((s) => s.source),
    ).toEqual(['good_a', 'good_b', 'bad_src']);

    clearSourceFailure('bad_src', t0 + 10_000);
    expect(isSourceCoolingDown('bad_src', t0 + 10_000)).toBe(false);
    expect(
      sortSourcesWithCooldown(list, t0 + 10_000).map((s) => s.source),
    ).toEqual(['bad_src', 'good_a', 'good_b']);
  });
});

it('实际失败在冷却期后继续降权，一周后过期', () => {
  const {
    recordPlaybackOutcome,
    sortByPlaybackHistory,
  } = require('../src/lib/player/source-cooldown');
  const now = Date.now();
  const list = [{ source: 'frequent' }, { source: 'rare' }, { source: 'new' }];
  recordPlaybackOutcome('frequent', false, now);
  recordPlaybackOutcome('rare', false, now);
  recordPlaybackOutcome('rare', true, now);
  expect(sortByPlaybackHistory(list, now + 3600000)).toEqual([
    list[2],
    list[1],
    list[0],
  ]);
  expect(sortByPlaybackHistory(list, now + 8 * 86400000)).toEqual(list);
});
