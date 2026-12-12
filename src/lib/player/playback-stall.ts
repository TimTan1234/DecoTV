// 分片重试不一定触发 fatal。拖动时目标仍在变化就重新计时；暂停时不换源。
export function createStallDetector() {
  let position = -1;
  let seeking = false;
  let since = 0;
  let reported = false;
  return (
    video: HTMLVideoElement | undefined,
    now: number,
    readyBackup = false,
  ) => {
    if (
      !video ||
      video.paused ||
      video.ended ||
      video.playbackRate === 0 ||
      (!video.seeking && !(video.currentTime > 0))
    ) {
      position = -1;
      return false;
    }
    if (video.currentTime !== position || Boolean(video.seeking) !== seeking) {
      position = video.currentTime;
      seeking = Boolean(video.seeking);
      since = now;
      reported = false;
    }
    const limit = seeking
      ? 10000
      : readyBackup && video.readyState < 3
        ? 8000
        : 15000;
    if (reported || now - since < limit) return false;
    reported = true;
    return true;
  };
}

/** 只在连续缺数据时增加默认档的预缓冲，保留手动档位及设备内存上限。 */
export function adjustedBufferLength(base: number, starved: boolean) {
  return starved ? Math.min(base * 1.5, 180) : base;
}

/** 观察实际播放推进率，识别反复恢复又停住的短卡；暂停、跳转和后台间隔不计入。 */
export function createPlaybackEfficiencyDetector() {
  let samples: Array<{ time: number; position: number; rate: number }> = [];
  let lastReportAt = -Infinity;
  return (video: HTMLVideoElement | undefined, now: number): boolean => {
    if (
      !video ||
      video.paused ||
      video.ended ||
      video.seeking ||
      !Number.isFinite(video.currentTime) ||
      video.currentTime <= 0 ||
      !Number.isFinite(video.playbackRate) ||
      video.playbackRate <= 0
    ) {
      samples = [];
      lastReportAt = -Infinity;
      return false;
    }
    const previous = samples[samples.length - 1];
    const elapsed = previous ? (now - previous.time) / 1000 : 0;
    const advance = previous ? video.currentTime - previous.position : 0;
    if (
      previous &&
      (elapsed <= 0 ||
        elapsed > 3 ||
        advance < -0.25 ||
        advance > elapsed * Math.max(previous.rate, video.playbackRate) + 2 ||
        previous.rate !== video.playbackRate)
    ) {
      samples = [];
      lastReportAt = -Infinity;
    }
    samples.push({
      time: now,
      position: video.currentTime,
      rate: video.playbackRate,
    });
    while (samples.length > 1 && now - samples[1].time >= 30000)
      samples.shift();
    const first = samples[0];
    const seconds = (now - first.time) / 1000;
    if (seconds < 25) return false;
    const efficiency =
      (video.currentTime - first.position) / (seconds * video.playbackRate);
    let stalledIntervals = 0;
    let stalls = 0;
    let inStall = false;
    for (let i = 1; i < samples.length; i++) {
      const stalled = samples[i].position - samples[i - 1].position < 0.1;
      if (stalled) stalledIntervals++;
      if (stalled && !inStall) stalls++;
      inStall = stalled;
    }
    if (efficiency >= 0.9) lastReportAt = -Infinity;
    if (
      now - lastReportAt < 30000 ||
      efficiency >= 0.8 ||
      stalledIntervals < 4 ||
      stalls < 2
    )
      return false;
    lastReportAt = now;
    return true;
  };
}

/** 仅将有当前位置媒体吞吐证据且留有带宽余量的源作为短卡自动切换目标。 */
export function isSustainableBackup(
  result: {
    speedKBps?: number;
    bandwidthBps?: number;
    hasError?: boolean;
    status?: string;
    playable?: boolean;
  },
  playbackRate = 1,
): boolean {
  const speed = result.speedKBps || 0;
  const required =
    (result.bandwidthBps && result.bandwidthBps > 0
      ? (result.bandwidthBps * 1.3) / 8192
      : 600) * Math.max(1, playbackRate);
  return (
    !result.hasError &&
    result.status !== 'failed' &&
    result.playable === true &&
    Number.isFinite(speed) &&
    speed >= required
  );
}
