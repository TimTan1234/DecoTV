/* global describe, expect, it */

const {
  calcLevelFromDrag,
  calcSeekTarget,
  formatPlayerTime,
  keepByDensity,
  lowerBoundByTime,
  pickDanmakuLane,
  resolveDanmakuArea,
  resolveGestureMode,
  resolveTapZone,
  scrollLaneBusyUntil,
  stepRate,
} = require('../src/lib/player/player-logic');

describe('formatPlayerTime', () => {
  it('formats minutes and hours', () => {
    expect(formatPlayerTime(0)).toBe('00:00');
    expect(formatPlayerTime(65.9)).toBe('01:05');
    expect(formatPlayerTime(3725)).toBe('1:02:05');
  });

  it('handles invalid input', () => {
    expect(formatPlayerTime(NaN)).toBe('00:00');
    expect(formatPlayerTime(-5)).toBe('00:00');
  });
});

describe('resolveGestureMode', () => {
  it('ignores small movement', () => {
    expect(resolveGestureMode(5, 5, 100, 0, 400)).toBeNull();
  });

  it('treats horizontal movement as seek', () => {
    expect(resolveGestureMode(40, 5, 100, 0, 400)).toBe('seek');
  });

  it('splits vertical movement into brightness (left) and volume (right)', () => {
    expect(resolveGestureMode(2, -40, 100, 0, 400)).toBe('brightness');
    expect(resolveGestureMode(2, -40, 300, 0, 400)).toBe('volume');
  });

  it('accounts for the player offset', () => {
    // 播放器左边缘在 500，x=550 位于左半边
    expect(resolveGestureMode(0, 40, 550, 500, 400)).toBe('brightness');
  });
});

describe('gesture math', () => {
  it('limits a full-width swipe to 3 minutes and clamps to the duration', () => {
    expect(calcSeekTarget(100, 200, 400, 3600)).toBeCloseTo(190);
    expect(calcSeekTarget(10, -400, 400, 3600)).toBe(0);
    expect(calcSeekTarget(50, 400, 400, 60)).toBe(60);
    expect(calcSeekTarget(5, 100, 400, 0)).toBe(5);
  });

  it('maps a vertical drag to 0-1', () => {
    // 往上拖增加，高度 100 时拖 80 对应满格
    expect(calcLevelFromDrag(0.2, -40, 100)).toBeCloseTo(0.7);
    expect(calcLevelFromDrag(0.9, -80, 100)).toBe(1);
    expect(calcLevelFromDrag(0.1, 80, 100)).toBe(0);
  });

  it('resolves double tap zones', () => {
    expect(resolveTapZone(10, 0, 300)).toBe('left');
    expect(resolveTapZone(150, 0, 300)).toBe('middle');
    expect(resolveTapZone(290, 0, 300)).toBe('right');
  });

  it('steps through playback rates and stops at both ends', () => {
    const rates = [0.5, 1, 2];
    expect(stepRate(rates, 1, 1)).toBe(2);
    expect(stepRate(rates, 2, 1)).toBe(2);
    expect(stepRate(rates, 0.5, -1)).toBe(0.5);
    expect(stepRate(rates, 1.5, 1)).toBe(2); // 未知倍速按 1x 处理
  });
});

describe('danmaku lanes', () => {
  it('picks the first free lane and drops when all lanes are busy', () => {
    expect(pickDanmakuLane([], 3, 100)).toBe(0);
    expect(pickDanmakuLane([200, 0, 0], 3, 100)).toBe(1);
    expect(pickDanmakuLane([200, 200, 200], 3, 100)).toBe(-1);
    expect(pickDanmakuLane([100], 1, 100)).toBe(0);
  });

  it('keeps a scrolling lane busy until the tail clears the entrance', () => {
    // 弹幕宽 100，容器宽 900：占用 8000 * (124/1000) ms
    expect(scrollLaneBusyUntil(1000, 8000, 100, 900)).toBeCloseTo(1000 + 992);
  });

  it('converts margins to a usable area', () => {
    expect(resolveDanmakuArea(400, [10, '25%'])).toEqual({
      top: 10,
      usable: 290,
    });
    expect(resolveDanmakuArea(400, [0, 0])).toEqual({ top: 0, usable: 400 });
    expect(resolveDanmakuArea(100, ['60%', '60%']).usable).toBe(0);
  });

  it('finds the first danmaku at or after a time', () => {
    const items = [{ time: 1 }, { time: 3 }, { time: 3 }, { time: 8 }];
    expect(lowerBoundByTime(items, 0)).toBe(0);
    expect(lowerBoundByTime(items, 3)).toBe(1);
    expect(lowerBoundByTime(items, 4)).toBe(3);
    expect(lowerBoundByTime(items, 99)).toBe(4);
  });

  it('thins danmaku by density in a stable way', () => {
    const kept = Array.from({ length: 1000 }, (_, i) => keepByDensity(i, 0.3));
    const ratio = kept.filter(Boolean).length / kept.length;
    expect(ratio).toBeGreaterThan(0.25);
    expect(ratio).toBeLessThan(0.35);
    expect(keepByDensity(7, 0.3)).toBe(keepByDensity(7, 0.3));
    expect(keepByDensity(7, 1)).toBe(true);
  });
});
