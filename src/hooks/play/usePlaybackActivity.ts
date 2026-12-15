import { type MutableRefObject, useCallback, useEffect, useRef } from 'react';

import { isBridgeEpisodeUrl } from '@/lib/tvbox/bridge-policy';

import type { DecoPlayerHandle } from '@/components/player/types';

// 按播放窗口统计 HLS 分片字节，不发送片名、地址和观看位置。
export function usePlaybackActivity(
  player: MutableRefObject<DecoPlayerHandle | null>,
  source: string,
  url: string,
  episode?: string,
  index?: number,
) {
  const bytes = useRef(0);
  const failure = useRef<() => void>(() => undefined);
  const addBytes = useCallback((size: number) => {
    bytes.current += size;
  }, []);
  useEffect(() => {
    if (!url || !source || source.startsWith('private_library')) return;
    const id =
      Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    const params =
      episode && isBridgeEpisodeUrl(episode)
        ? new URL(episode, window.location.href).searchParams
        : null;
    const version =
      params?.get('s') === source
        ? params.get('r') + '.' + params.get('i')
        : undefined;
    let seq = 0;
    let anchor: { time: number; frames: number } | undefined;
    let observed: HTMLVideoElement | undefined;
    let sent = false;
    let last = performance.now();
    bytes.current = 0;
    const report = (playing: boolean, failed = false) => {
      const video = player.current?.video;
      const now = performance.now();
      const mbps =
        playing && player.current?.hls && now - last >= 1000
          ? (bytes.current * 8) / (now - last) / 1000
          : null;
      bytes.current = 0;
      last = now;
      const quality = playing ? video?.getVideoPlaybackQuality?.() : undefined;
      const frames = quality
        ? quality.totalVideoFrames - quality.droppedVideoFrames
        : 0;
      const sample =
        video && quality && playing
          ? { time: video.currentTime, frames }
          : undefined;
      const advanced = !!(
        anchor &&
        sample &&
        sample.time - anchor.time >= 0.35 &&
        sample.frames > anchor.frames
      );
      anchor = sample;
      if (!playing && !sent && !failed) return;
      sent = playing;
      void fetch('/api/playback/activity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: !playing,
        body: JSON.stringify({
          id,
          source,
          playing,
          failed,
          ...(version && { version, seq: ++seq, advanced }),
          mbps,
          height: video?.videoHeight || 0,
        }),
      }).catch(() => undefined);
    };
    const stop = () => report(false);
    const observe = (video?: HTMLVideoElement) => {
      if (observed === video) return;
      anchor = undefined;
      for (const event of [
        'pause',
        'ended',
        'error',
        'seeking',
        'emptied',
        'waiting',
      ]) {
        observed?.removeEventListener?.(event, stop);
        video?.addEventListener?.(event, stop);
      }
      observed = video;
    };
    const tick = () => {
      const video = player.current?.video;
      observe(video ?? undefined);
      report(
        Boolean(
          video &&
          !video.paused &&
          !video.ended &&
          !video.error &&
          !video.seeking &&
          video.readyState >= 2 &&
          video.videoWidth &&
          video.videoHeight &&
          video.currentTime > 0,
        ),
      );
    };
    failure.current = () => report(false, true);
    const timer = setInterval(tick, 10000);
    window.addEventListener('pagehide', stop);
    return () => {
      failure.current = () => undefined;
      window.removeEventListener('pagehide', stop);
      clearInterval(timer);
      observe();
      stop();
    };
  }, [source, url, player, episode, index]);
  return { addBytes, failure };
}
