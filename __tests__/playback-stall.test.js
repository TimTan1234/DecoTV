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

const {
  createPlaybackEfficiencyDetector,
  isSustainableBackup,
} = require('../src/lib/player/playback-stall');

describe('反复短卡与备用源验证', () => {
  it('识别反复短卡并限制重试频率，持续卡顿时允许再次检测', () => {
    const detect = createPlaybackEfficiencyDetector();
    const video = { currentTime: 1580, playbackRate: 1 };
    const hits = [];
    for (let i = 0; i <= 65; i++) {
      if (i && i % 5 < 3) video.currentTime++;
      if (detect(video, i * 1000)) hits.push(i);
    }
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[1] - hits[0]).toBeGreaterThanOrEqual(30);
  });

  it('稳定播放、倍速播放和拖动不触发短卡', () => {
    const detect = createPlaybackEfficiencyDetector();
    const video = { currentTime: 1580, playbackRate: 1.5 };
    for (let i = 0; i < 80; i++) {
      video.currentTime += 1.5;
      expect(detect(video, i * 1000)).toBe(false);
    }
    video.seeking = true;
    expect(detect(video, 80000)).toBe(false);
    video.seeking = false;
    video.currentTime = 2200;
    expect(detect(video, 81000)).toBe(false);
    video.paused = true;
    expect(detect(video, 82000)).toBe(false);
  });

  it('仅接受当前位置测速足够快且可播放的备用源', () => {
    const base = { status: 'ok', playable: true, bandwidthBps: 2185000 };
    expect(isSustainableBackup({ ...base, speedKBps: 100 })).toBe(false);
    expect(isSustainableBackup({ ...base, speedKBps: 500 })).toBe(true);
    expect(isSustainableBackup({ ...base, speedKBps: 500 }, 2)).toBe(false);
    expect(
      isSustainableBackup({ ...base, speedKBps: 500, hasError: true }),
    ).toBe(false);
    expect(
      isSustainableBackup({ ...base, speedKBps: 500, playable: false }),
    ).toBe(false);
    expect(
      isSustainableBackup({ ...base, speedKBps: 500, bandwidthBps: 0 }),
    ).toBe(false);
  });
});
