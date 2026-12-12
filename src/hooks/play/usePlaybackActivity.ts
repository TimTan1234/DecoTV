import { type MutableRefObject, useCallback, useEffect, useRef } from 'react';

import type { DecoPlayerHandle } from '@/components/player/types';

// 按播放窗口统计 HLS 分片字节，不发送片名、地址和观看位置。
export function usePlaybackActivity(
  player: MutableRefObject<DecoPlayerHandle | null>,
  source: string,
  url: string,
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
          mbps,
          height: video?.videoHeight || 0,
        }),
      }).catch(() => undefined);
    };
    const tick = () => {
      const video = player.current?.video;
      report(
        Boolean(
          video && !video.paused && !video.ended && video.currentTime > 0,
        ),
      );
    };
    failure.current = () => report(false, true);
    const timer = setInterval(tick, 10000);
    const stop = () => report(false);
    window.addEventListener('pagehide', stop);
    return () => {
      failure.current = () => undefined;
      window.removeEventListener('pagehide', stop);
      clearInterval(timer);
      stop();
    };
  }, [source, url, player]);
  return { addBytes, failure };
}
