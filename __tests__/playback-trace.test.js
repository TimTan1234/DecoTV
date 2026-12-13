/* global it, expect, jest */
const { act, renderHook } = require('@testing-library/react');
const { useSourceProbing } = require('../src/hooks/play/useSourceProbing');

jest.mock('../src/hooks/play/usePlayPersistence', () => ({
  isPrivateLibrarySource: () => false,
}));

// 第二集从 26:10 开始的 Chromium 实测。每秒采一次 currentTime 和 readyState，
// 5 次缓冲耗尽，每次都未达到连续 8 秒。测试不向外网发请求。
const trace = [
  [2, 1570.18, 1570.18, 1570.18],
  [4, 1571.17, 1572.17, 1573.17],
  [2, 1574.06, 1574.06],
  [4, 1574.16, 1575.16],
  [2, 1576.05, 1576.05],
  [4, 1576.61, 1577.61],
  [2, 1578.09, 1578.09, 1578.09, 1578.09, 1578.09, 1578.09],
  [4, 1578.55, 1579.55, 1580.55, 1581.55, 1582.55, 1583.55],
  [2, 1583.67, 1583.67, 1583.67, 1583.67, 1583.67],
];

it.each([
  ['同位置复测足够快，携带进度切换一次', 1200, 1, 'stalled'],
  ['备用源开头快但同位置过慢，留在原源', 50, 0, 'stalled'],
  ['复测时原源恢复播放，不切换', 1200, 0, 'recovered'],
  ['复测时用户暂停，不切换', 1200, 0, 'paused'],
  ['复测时用户跳转，不切换', 1200, 0, 'seek'],
])('短卡回放：%s', async (_, measured, switches, ending) => {
  const original = global.fetch;
  jest.useFakeTimers();
  sessionStorage.clear();
  localStorage.clear();
  const sources = ['active', 'backup'].map((source) => ({
    source,
    source_name: source,
    id: '1',
    title: 'test',
    episodes: ['first', 'https://example.org/' + source + '.m3u8'],
  }));
  const video = {
    currentTime: 1570,
    readyState: 4,
    playbackRate: 1,
    duration: 2801,
    paused: false,
    ended: false,
    seeking: false,
  };
  const options = {
    loading: false,
    videoTitleRef: { current: '' },
    detail: null,
    detailRef: { current: sources[0] },
    currentSource: 'active',
    currentSourceRef: { current: 'active' },
    currentId: '1',
    currentIdRef: { current: '1' },
    currentEpisodeIndex: 1,
    currentEpisodeIndexRef: { current: 1 },
    videoUrl: sources[0].episodes[1],
    playerRef: {
      current: {
        video,
        get currentTime() {
          return video.currentTime;
        },
        duration: video.duration,
      },
    },
    availableSources: sources,
    resumeTimeRef: { current: null },
    setVideoUrl: jest.fn(),
    setIsVideoLoading: jest.fn(),
    setVideoLoadingStage: jest.fn(),
    showToast: jest.fn(),
    onSwitchSource: jest.fn(),
  };
  const probes = [];
  global.fetch = jest.fn(async (path) => {
    const params = new URL(path, location.origin).searchParams;
    const pos = Number(params.get('position'));
    const backup = params.get('source') === 'backup';
    if (backup && pos) probes.push(pos);
    return {
      ok: true,
      json: async () => ({
        status: 'ok',
        mediaType: 'hls',
        playbackUrl: params.get('url'),
        quality: '1080p',
        mediaFingerprint: params.get('source'),
        bandwidthBps: 2185000,
        durationSeconds: 2801,
        speedKBps: backup ? (pos ? measured : 1500) : 120,
        startupTimeMs: 200,
        playable: true,
        hasError: false,
      }),
    };
  });
  // 播放页每次渲染都会重新创建这两个回调。进度刷新不能重置检测窗口。
  const { result, unmount, rerender } = renderHook(() =>
    useSourceProbing({
      ...options,
      showToast: (...args) => options.showToast(...args),
      onSwitchSource: (...args) => options.onSwitchSource(...args),
    }),
  );
  try {
    result.current.markPlaybackCanStart();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    // 末尾 5 秒分别模拟持续卡顿、恢复、暂停和跳转。
    const replay =
      ending === 'recovered'
        ? [
            ...trace.slice(0, -1),
            [4, 1584.55, 1585.55, 1586.55, 1587.55, 1588.55],
          ]
        : trace;
    for (const [state, ...times] of replay) {
      for (const time of times) {
        const finalStall = time === 1583.67;
        video.paused = finalStall && ending === 'paused';
        video.seeking = finalStall && ending === 'seek';
        video.currentTime = video.seeking ? 1800 : time;
        video.readyState = state;
        rerender();
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1000);
        });
      }
    }
    expect(probes.length).toBeGreaterThan(0);
    expect(options.onSwitchSource).toHaveBeenCalledTimes(switches);
    if (switches) {
      expect(options.onSwitchSource).toHaveBeenCalledWith(
        'backup',
        '1',
        'test',
        sources[1],
        expect.any(AbortSignal),
        expect.any(Number),
        1,
      );
      expect(options.resumeTimeRef.current).toBeGreaterThanOrEqual(1574);
      expect(options.resumeTimeRef.current).toBeLessThanOrEqual(
        video.currentTime,
      );
    }
  } finally {
    unmount();
    global.fetch = original;
    jest.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  }
});
