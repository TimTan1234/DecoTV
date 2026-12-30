import { type MutableRefObject, useCallback, useEffect, useRef } from 'react';

import { hasVideoFrame } from '@/lib/player/video-frame';
import { isBridgeEpisodeUrl } from '@/lib/tvbox/bridge-policy';

import type { DecoPlayerHandle } from '@/components/player/types';

// 按播放窗口统计 HLS 分片字节，不发送片名、地址和观看位置。
export function usePlaybackActivity(
  player: MutableRefObject<DecoPlayerHandle | null>,
  source: string,
  url: string,
  episode?: string,
  index?: number,
  mediaVersion?: string,
) {
  const bytes = useRef(0);
  const failure = useRef<() => void>(() => undefined);
  const visible = useRef<() => void>(() => undefined);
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
    type Phase = 'starting' | 'playing' | 'waiting' | 'stopped';
    let phase: Phase = 'stopped';
    let started = false;
    let failedSource = false;
    let last = performance.now();
    bytes.current = 0;
    const report = (next: Phase, failed = false, heartbeat = false) => {
      if (failedSource || (!failed && phase === next && !heartbeat)) return;
      failedSource = failed;
      phase = next;
      const playing = next === 'playing';
      if (playing) started = true;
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
      void fetch('/api/playback/activity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: !playing,
        body: JSON.stringify({
          id,
          source,
          playing,
          phase,
          failed,
          ...(version && { version, seq: ++seq, advanced }),
          // Only a server-issued opaque version. No episode data or media URL.
          ...(version && advanced && mediaVersion && { mediaVersion }),
          mbps,
          height: video?.videoHeight || 0,
        }),
      }).catch(() => undefined);
    };
    const stop = () => report('stopped');
    const waiting = () => {
      const video = player.current?.video;
      if (video && !video.paused && !video.ended)
        report(started ? 'waiting' : 'starting');
    };
    const playing = () => {
      const video = player.current?.video;
      if (video && !video.paused && !video.seeking && hasVideoFrame(video))
        report('playing');
    };
    const pause = () => {
      // Provider setup can pause or empty a new element before its first frame.
      if (started) stop();
    };
    const listeners = {
      pause,
      ended: stop,
      error: stop,
      seeking: waiting,
      emptied: pause,
      waiting,
      playing,
    };
    const observe = (video?: HTMLVideoElement) => {
      if (observed === video) return;
      anchor = undefined;
      for (const [name, handler] of Object.entries(listeners)) {
        observed?.removeEventListener?.(name, handler);
        video?.addEventListener?.(name, handler);
      }
      observed = video;
    };
    const tick = () => {
      const video = player.current?.video;
      observe(video ?? undefined);
      if (!video || video.ended || video.error || video.paused) {
        if (
          started ||
          phase !== 'starting' ||
          video?.ended ||
          video?.error ||
          hasVideoFrame(video)
        )
          stop();
        else report('starting', false, true);
        return;
      }
      const ready =
        !video.seeking &&
        hasVideoFrame(video) &&
        video.currentTime > 0 &&
        (phase !== 'waiting' || video.readyState >= 3);
      report(ready ? 'playing' : started ? 'waiting' : 'starting', false, true);
    };
    failure.current = () => report('stopped', true);
    visible.current = () => {
      observe(player.current?.video ?? undefined);
      playing();
    };
    observe(player.current?.video ?? undefined);
    report('starting');
    const timer = setInterval(tick, 10000);
    window.addEventListener('pagehide', stop);
    return () => {
      failure.current = () => undefined;
      visible.current = () => undefined;
      window.removeEventListener('pagehide', stop);
      clearInterval(timer);
      observe();
      stop();
    };
  }, [source, url, player, episode, index, mediaVersion]);
  return { addBytes, failure, visible };
}
