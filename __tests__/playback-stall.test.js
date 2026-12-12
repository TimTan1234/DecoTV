/* global describe, expect, it */
const { createStallDetector } = require('../src/lib/player/playback-stall');

describe('播放中途卡顿', () => {
  it('26:20 停住满 15 秒只报告一次，进度恢复后重新计时', () => {
    const stalled = createStallDetector();
    const video = { currentTime: 1580 };
    expect(stalled(video, 0)).toBe(false);
    expect(stalled(video, 14999)).toBe(false);
    expect(stalled(video, 15000)).toBe(true);
    expect(stalled(video, 16000)).toBe(false);
    video.currentTime++;
    expect(stalled(video, 17000)).toBe(false);
    expect(stalled(video, 32000)).toBe(true);
  });

  it.each([
    undefined,
    { currentTime: 0 },
    { currentTime: 1580, paused: true },
    { currentTime: 1580, seeking: true },
    { currentTime: 1580, ended: true },
    { currentTime: 1580, playbackRate: 0 },
  ])('非正常播放状态 %j 重置计时', (inactive) => {
    const stalled = createStallDetector();
    const video = { currentTime: 1580 };
    stalled(video, 0);
    expect(stalled(inactive, 20000)).toBe(false);
    expect(stalled(video, 40000)).toBe(false);
  });
});

it('持续拖动不换源，停在同一跳转位置 10 秒后触发一次恢复', () => {
  const detect = createStallDetector();
  const video = { currentTime: 10, seeking: true };
  expect(detect(video, 0)).toBe(false);
  video.currentTime = 1580;
  expect(detect(video, 12000)).toBe(false);
  expect(detect(video, 21999)).toBe(false);
  expect(detect(video, 22000)).toBe(true);
  expect(detect(video, 24000)).toBe(false);
});
it('有复测成功的备用源且缓冲耗尽时缩短等待，暂停时不触发', () => {
  const detect = createStallDetector();
  const video = { currentTime: 1580, readyState: 2 };
  detect(video, 0, true);
  expect(detect(video, 8000, true)).toBe(true);
  expect(detect({ ...video, paused: true, seeking: true }, 30000, true)).toBe(
    false,
  );
});
