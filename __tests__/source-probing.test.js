/* global it, expect, jest */
const { act, renderHook } = require('@testing-library/react');
const { useSourceProbing } = require('../src/hooks/play/useSourceProbing');

jest.mock('../src/lib/player/browser-probe', () => ({
  measureHlsInBrowser: jest.fn(),
}));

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

it('重新进入第二集时重新优选：第一集 A 快，第二集 A 失败而 B 流畅', async () => {
  const original = global.fetch;
  const sources = ['A', 'B'].map((source) => ({
    source,
    source_name: source,
    id: 'id',
    title: 'test',
    episodes: [
      `https://example.org/${source}-1`,
      `https://example.org/${source}-2`,
    ],
  }));
  global.fetch = jest.fn(async (path) => {
    const params = new URL(path, location.origin).searchParams;
    const source = params.get('source');
    const secondEpisode = params.get('url').endsWith('-2');
    const failed = secondEpisode && source === 'A';
    return {
      ok: true,
      json: async () => ({
        status: failed ? 'failed' : 'ok',
        hasError: failed,
        mediaType: 'hls',
        playbackUrl: failed ? '' : params.get('url'),
        quality: source === 'B' ? '720p' : '1080p',
        speedKBps: source === 'B' ? 900 : 1500,
        startupTimeMs: source === 'B' ? 300 : 100,
        playable: !failed,
        durationSeconds: 1800,
      }),
    };
  });
  const options = {
    loading: true,
    detail: sources[0],
    detailRef: { current: sources[0] },
    videoTitleRef: { current: 'test' },
    videoYearRef: { current: '2024' },
    currentSource: 'A',
    currentSourceRef: { current: 'A' },
    currentId: 'id',
    currentIdRef: { current: 'id' },
    currentEpisodeIndex: 0,
    currentEpisodeIndexRef: { current: 0 },
    videoUrl: sources[0].episodes[0],
    playerRef: { current: { video: { playbackRate: 1 }, duration: 1800 } },
    availableSources: sources,
    resumeTimeRef: { current: 0 },
    setVideoUrl: jest.fn(),
    setVideoLoadingStage: jest.fn(),
    setIsVideoLoading: jest.fn(),
    setError: jest.fn(),
    showToast: jest.fn(),
    onSwitchSource: jest.fn(),
  };
  const { result, unmount } = renderHook(() => useSourceProbing(options));
  try {
    const first = await act(async () =>
      result.current.preferBestSource(sources, sources, 0, 0),
    );
    expect(first.source).toBe('A');
    const second = await act(async () =>
      result.current.preferBestSource(sources, sources, 1, 0),
    );
    expect(second.source).toBe('B');
  } finally {
    unmount();
    global.fetch = original;
  }
});

it('当前位置验证失败的 B 不会覆盖当前位置验证成功的 C', async () => {
  const original = global.fetch;
  let atPlaybackPosition = false;
  const sources = ['A', 'B', 'C'].map((source) => ({
    source,
    source_name: source,
    id: 'id',
    title: 'test',
    episodes: [`https://example.org/${source}-1`],
  }));
  global.fetch = jest.fn(async (path) => {
    const params = new URL(path, location.origin).searchParams;
    const source = params.get('source');
    const positioned = Number(params.get('position')) > 0;
    const failed = atPlaybackPosition && positioned && source === 'B';
    return {
      ok: true,
      json: async () => ({
        status: failed ? 'failed' : 'ok',
        hasError: failed,
        mediaType: 'hls',
        playbackUrl: failed ? '' : params.get('url'),
        quality: '1080p',
        mediaFingerprint: source,
        speedKBps: source === 'B' ? 1500 : source === 'C' ? 1200 : 800,
        startupTimeMs: source === 'B' ? 100 : source === 'C' ? 200 : 300,
        playable: !failed,
        durationSeconds: 1800,
      }),
    };
  });
  const options = {
    loading: true,
    detail: sources[0],
    detailRef: { current: sources[0] },
    videoTitleRef: { current: 'test' },
    videoYearRef: { current: '2024' },
    currentSource: 'A',
    currentSourceRef: { current: 'A' },
    currentId: 'id',
    currentIdRef: { current: 'id' },
    currentEpisodeIndex: 0,
    currentEpisodeIndexRef: { current: 0 },
    videoUrl: sources[0].episodes[0],
    playerRef: {
      current: {
        video: { playbackRate: 1 },
        currentTime: 120,
        duration: 1800,
      },
    },
    availableSources: sources,
    resumeTimeRef: { current: null },
    setVideoUrl: jest.fn(),
    setVideoLoadingStage: jest.fn(),
    setIsVideoLoading: jest.fn(),
    setError: jest.fn(),
    showToast: jest.fn(),
    onSwitchSource: jest.fn(),
  };
  const { result, unmount } = renderHook(() => useSourceProbing(options));
  try {
    const first = await act(async () =>
      result.current.preferBestSource(sources, sources, 0, 0),
    );
    expect(first.source).toBe('B');
    atPlaybackPosition = true;
    await act(async () => {
      result.current.autoSwitchToNextVerifiedSourceRef.current(
        '当前源失败',
        'fragment',
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(options.onSwitchSource).toHaveBeenCalledWith(
      'C',
      'id',
      'test',
      sources[2],
      expect.any(AbortSignal),
      120,
      0,
    );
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
      mediaFingerprint: new URL(path, location.origin).searchParams.get(
        'source',
      ),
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
    expect(options.onSwitchSource).toHaveBeenCalledWith(
      'backup',
      '1',
      'test',
      sources[1],
      expect.any(AbortSignal),
      1580,
      1,
    );
    expect(options.resumeTimeRef.current).toBe(1580);
  } finally {
    unmount();
    jest.useRealTimers();
    global.fetch = original;
  }
});

it('T09 an old browser measurement cannot write back after a 1→2→1 Hook rerender', async () => {
  const browser = require('../src/lib/player/browser-probe');
  const previousConfig = window.RUNTIME_CONFIG;
  const previousFetch = global.fetch;
  window.RUNTIME_CONFIG = { M3U8_CLIENT_DIRECT: true };
  const pending = [];
  const measure = browser.measureHlsInBrowser.mockImplementation(
    () => new Promise((resolve) => pending.push(resolve)),
  );
  const line = {
    source: 'A',
    id: '1',
    episodes: [
      'https://fixture.example/1.m3u8',
      'https://fixture.example/2.m3u8',
    ],
  };
  const index = { current: 0 };
  const intentRef = { current: { generation: 1, kind: 'initial' } };
  const fetch = jest.fn(async (url) => ({
    ok: true,
    json: async () => ({
      status: 'ok',
      playable: true,
      mediaType: 'hls',
      playbackUrl: new URL(url, location.origin).searchParams.get('url'),
      speedKBps: 650,
      startupTimeMs: 300,
    }),
  }));
  global.fetch = fetch;
  const { result, rerender, unmount } = renderHook(
    ({ episode, intent }) =>
      useSourceProbing({
        loading: true,
        availableSources: [line],
        currentEpisodeIndex: episode,
        currentEpisodeIndexRef: index,
        detailRef: { current: line },
        intent,
        intentRef,
      }),
    { initialProps: { episode: 0, intent: intentRef.current } },
  );
  try {
    let old;
    await act(async () => {
      old = result.current
        .preferBestSource([line], [line], 0, 0)
        .catch((error) => error);
    });
    expect(pending).toHaveLength(1);
    for (const episode of [1, 0]) {
      index.current = episode;
      intentRef.current = {
        generation: intentRef.current.generation + 1,
        kind: 'episode-change',
      };
      rerender({ episode, intent: intentRef.current });
    }
    await act(async () => {
      pending[0]({ speedKBps: 9000, startupTimeMs: 1 });
      expect((await old).name).toBe('AbortError');
    });
    expect(result.current.sourceVideoInfoMap.size).toBe(0);
    await act(async () => {
      const fresh = result.current.preferBestSource([line], [line], 0, 0);
      pending[1]({ speedKBps: 650, startupTimeMs: 300 });
      expect(await fresh).toBe(line);
    });
    expect(result.current.sourceVideoInfoMap.get('A-1').speedKBps).toBe(650);
  } finally {
    unmount();
    measure.mockReset();
    window.RUNTIME_CONFIG = previousConfig;
    global.fetch = previousFetch;
  }
});
