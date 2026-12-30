import type { MediaPlayerInstance } from '@vidstack/react';

// Vidstack exposes the current seekable window as duration. During a VOD
// seek its start can move even though the end of the movie hasn't changed.
export function mediaDuration(player?: MediaPlayerInstance | null) {
  if (!player) return 0;
  const state = player.state;
  const windowDuration = player.duration;
  if (state?.live || state?.clipStartTime || state?.clipEndTime > 0)
    return windowDuration;
  const provider = player.provider as { video?: HTMLVideoElement } | null;
  const duration = provider?.video?.duration || state?.intrinsicDuration;
  return duration && Number.isFinite(duration) && duration >= player.currentTime
    ? duration
    : windowDuration;
}
