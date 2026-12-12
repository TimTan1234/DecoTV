/* global it, expect, jest */
const { act, renderHook } = require('@testing-library/react');
const { useSourceProbing } = require('../src/hooks/play/useSourceProbing');

jest.mock('../src/hooks/play/usePlayPersistence', () => ({
  isPrivateLibrarySource: () => false,
}));

it('续播时实际探测第二集的 26:20，绕开故障历史源，等待并发候选', async () => {
  const original = global.fetch;
  const sources = ['history', 'slow', 'sd', 'fast'].map((source) => ({
    source,
    id: 'id',
    episodes: ['https://example.org/first', 'https://example.org/' + source],
  }));
  const options = {
    loading: true,
    detail: null,
    detailRef: { current: null },
    setVideoUrl: jest.fn(),
    currentEpisodeIndexRef: { current: 0 },
    availableSources: sources,
  };
  const { result, unmount } = renderHook(() => useSourceProbing(options));
  global.fetch = jest.fn(async (path) => {
    const params = new URL(path, location.origin).searchParams;
    const source = params.get('source');
    if (source === 'fast')
      await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      ok: true,
      json: async () => ({
        status: source === 'history' ? 'failed' : 'ok',
        hasError: source === 'history',
        mediaType: 'hls',
        playbackUrl: params.get('url'),
        quality: source === 'sd' ? '480p' : '1080p',
        speedKBps: source === 'slow' ? 200 : 1500,
        startupTimeMs: 200,
      }),
    };
  });
  try {
    let selected;
    await act(async () => {
      selected = await result.current.preferBestSource(
        sources,
        sources,
        1,
        1580,
        sources[0],
      );
    });
    expect(selected.source).toBe('fast');
    expect(global.fetch).toHaveBeenCalledTimes(4);
    for (const [path] of global.fetch.mock.calls) {
      const params = new URL(path, location.origin).searchParams;
      expect(params.get('url')).toBe(
        'https://example.org/' + params.get('source'),
      );
      expect(params.get('position')).toBe('1580');
      expect(params.get('sample')).toBe('1');
    }
  } finally {
    unmount();
    global.fetch = original;
  }
});

it('低缓冲时复查备用源，卡住 15 秒后携带第二集进度切换', async () => {
  const original = global.fetch;
  jest.useFakeTimers();
  const sources = ['active', 'backup'].map((source) => ({
    source,
    source_name: source,
    id: '1',
    title: 'test',
    episodes: ['first', 'https://example.org/' + source],
  }));
  const video = {
    currentTime: 1580,
    readyState: 2,
    playbackRate: 1,
    duration: 2000,
  };
  const options = {
    detail: null,
    detailRef: { current: sources[0] },
    currentSource: 'active',
    currentSourceRef: { current: 'active' },
    currentId: '1',
    currentIdRef: { current: '1' },
    currentEpisodeIndex: 1,
    currentEpisodeIndexRef: { current: 1 },
    videoUrl: sources[0].episodes[1],
    playerRef: { current: { video, currentTime: 1580 } },
    availableSources: sources,
    resumeTimeRef: { current: null },
    setVideoUrl: jest.fn(),
    setIsVideoLoading: jest.fn(),
    setVideoLoadingStage: jest.fn(),
    showToast: jest.fn(),
    onSwitchSource: jest.fn(),
  };
  global.fetch = jest.fn(async (path) => ({
    ok: true,
    json: async () => ({
      status: 'ok',
      mediaType: 'hls',
      playbackUrl: new URL(path, location.origin).searchParams.get('url'),
      quality: '1080p',
      speedKBps: 1200,
      startupTimeMs: 100,
      playable: true,
    }),
  }));
  const { unmount } = renderHook(() => useSourceProbing(options));
  try {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(4000);
    });
    expect(
      global.fetch.mock.calls.some(
        ([path]) =>
          path.includes('position=1580') && path.includes('source=backup'),
      ),
    ).toBe(true);
    expect(options.onSwitchSource).not.toHaveBeenCalled();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(13000);
    });
    expect(options.onSwitchSource).toHaveBeenCalledTimes(1);
    expect(options.onSwitchSource).toHaveBeenCalledWith('backup', '1', 'test');
    expect(options.resumeTimeRef.current).toBe(1580);
  } finally {
    unmount();
    jest.useRealTimers();
    global.fetch = original;
  }
});
