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
