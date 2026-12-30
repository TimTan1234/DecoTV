// Vidstack synthesizes canplay as soon as the HLS manifest is parsed.
// For browsers without frame counters, require real video data and dimensions.
export function hasVideoFrame(video?: HTMLVideoElement | null) {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight)
    return false;
  const quality = video.getVideoPlaybackQuality?.();
  return (
    !quality || quality.totalVideoFrames > (quality.droppedVideoFrames || 0)
  );
}
