/* global afterEach, beforeEach, expect, it, jest */
const React = require('react');
const { act, fireEvent, render, screen } = require('@testing-library/react');
const { TextDecoder, TextEncoder } = require('node:util');
const Hls = require('hls.js').default || require('hls.js');
const PlayPage = require('../src/app/play/page').default;

let mockParams;
let mockVideo;
let mockPlayer;
let mockHls;
let mockEvents;

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => mockParams,
}));
jest.mock('next/dynamic', () => () => () => null);
jest.mock(
  '@/components/PageLayout',
  () =>
    ({ children }) =>
      children,
);
jest.mock('@/components/MovieMetaInfo', () => ({ MovieMetaInfo: () => null }));
jest.mock('@/components/MovieRecommends', () => ({
  MovieRecommends: () => null,
}));
jest.mock('@/components/MovieReviews', () => ({ MovieReviews: () => null }));
let mockRecords, mockCycle, mockRecovery, mockStamp;
const mockSave = jest.fn();
jest.mock('@/lib/db.client', () => ({
  getAllPlayRecords: async () => mockRecords,
  savePlayRecord: (...args) => mockSave(...args),
  getAllFavorites: async () => ({}),
  subscribeToDataUpdates: () => () => {},
}));
jest.mock('@/hooks/play/useSourceProbing', () => ({
  ...jest.requireActual('@/hooks/play/useSourceProbing'),
  useSourceProbing(options) {
    const result = jest
      .requireActual('@/hooks/play/useSourceProbing')
      .useSourceProbing(options);
    mockRecovery = result.recoveryRef;
    return result;
  },
}));
jest.mock('@/hooks/useCast', () => ({
  useCast: () => ({}),
  isIOSPlatform: () => false,
}));
jest.mock('@/hooks/useDoubanInfo', () => ({ useDoubanInfo: () => ({}) }));
jest.mock('@/hooks/play/usePlayMetadata', () => ({
  ...jest.requireActual('@/hooks/play/usePlayMetadata'),
  usePlayMetadata: () => ({}),
}));
// T36+ keep the real controls and event forwarding. Only Vidstack and
// the underlying media clock are simulated for these cases.
let mockUseControls, mockMedia, mockUrls;
jest.mock('@vidstack/react', () => {
  const React = require('react');
  return {
    MediaProvider: () => null,
    Poster: () => null,
    useMediaPlayer: () => mockPlayer,
    useMediaState: (key) => mockPlayer[key],
    isHLSProvider: () => true,
    MediaPlayer: React.forwardRef((props, ref) => {
      mockMedia = props;
      const initial = React.useRef(props);
      React.useImperativeHandle(ref, () => mockPlayer);
      React.useEffect(() => {
        mockUrls.push(initial.current.src.src);
        initial.current.onProviderChange(mockPlayer.provider);
      }, []);
      return React.createElement(
        'div',
        {
          'data-testid': 'player',
          'data-url': props.src.src,
        },
        props.children,
      );
    }),
  };
});
jest.mock('@/components/player/DecoPlayer', () => {
  const React = require('react');
  const FixturePlayer = React.forwardRef((props, ref) => {
    mockCycle = React.useRef(props);
    mockCycle.current = props;
    React.useEffect(() => {
      if (props.src.includes('/X/1')) mockStamp?.('url');
    }, [props.src]);
    React.useImperativeHandle(ref, () => mockPlayer);
    React.useEffect(() => mockCycle.current.onHlsInstance(mockHls), []);
    return React.createElement(
      'div',
      { 'data-testid': 'player', 'data-url': props.src },
      React.createElement('button', { onClick: props.onNext }, '测试下一集'),
      React.createElement(
        'button',
        {
          onClick: () => {
            props.onCanPlay();
            props.onPlaying();
          },
        },
        '测试可播放',
      ),
      React.createElement(
        'button',
        { onClick: props.onDirectFallback },
        '测试代理回退',
      ),
      React.createElement(
        'button',
        { onClick: () => props.episodes?.onSelect(0) },
        '测试第一集',
      ),
      props.loadingText,
    );
  });
  return React.forwardRef((props, ref) => {
    const Player = mockUseControls
      ? jest.requireActual('@/components/player/DecoPlayer').default
      : FixturePlayer;
    return React.createElement(Player, { ...props, ref });
  });
});

const source = (name, episodes = 2) => ({
  source: name,
  id: 'id',
  source_name: name,
  title: 'Fixture',
  year: '2024',
  poster: '',
  episodes: Array.from(
    { length: episodes },
    (_, i) => `https://fixture.example/${name}/${i + 1}.m3u8`,
  ),
  episodes_titles: ['第1集', '第2集'].slice(0, episodes),
});
const json = (value) => ({ ok: true, json: async () => value });
const never = () => new Promise(() => {});
const stream = (frames) => ({
  ok: true,
  body: {
    getReader() {
      let cursor = 0;
      return {
        async read() {
          const item = frames[cursor++];
          if (!item) return { done: true };
          const [delay, value] = item;
          if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
          return {
            value: new TextEncoder().encode(
              `data: ${JSON.stringify(value)}\n\n`,
            ),
          };
        },
      };
    },
  },
});
const start = (totalSources) => [0, { type: 'start', totalSources }];
const found = (delay, ...results) => [
  delay,
  { type: 'source_result', results },
];
const tick = (ms = 0) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
const emit = (event, data) => act(() => mockEvents.get(event)?.(event, data));
const fatal = () =>
  emit(Hls.Events.ERROR, {
    fatal: true,
    type: Hls.ErrorTypes.NETWORK_ERROR,
    details: 'manifestLoadError',
  });
const currentUrl = () => screen.getByTestId('player').dataset.url;
const play = () => fireEvent.click(screen.getByText('测试可播放'));
const next = () => fireEvent.click(screen.getByText('测试下一集'));

function network({
  initial = [source('A'), source('B')],
  firstRound,
  expand,
  probe,
} = {}) {
  global.fetch = jest.fn(async (path, options) => {
    const url = new URL(path, location.origin);
    const name = url.searchParams.get('source');
    const media = url.searchParams.get('url');
    if (url.pathname === '/api/detail')
      return json(initial.find((item) => item.source === name));
    if (url.pathname === '/api/search/ws') {
      if (!url.searchParams.has('expand'))
        return firstRound
          ? firstRound()
          : stream([start(initial.length), found(0, ...initial)]);
      return expand ? expand(url, options) : stream([start(0)]);
    }
    if (url.pathname === '/api/playback/probe') {
      const evidence = {
        status: 'ok',
        playable: true,
        mediaType: 'hls',
        playbackUrl: media,
        quality: '720p',
        speedKBps: 1500,
        durationSeconds: 1800,
        startupTimeMs: 100,
        mediaFingerprint: name,
      };
      return probe ? probe(url, options, evidence) : json(evidence);
    }
    if (url.pathname === '/api/playback/resolve')
      return json({ playbackUrl: media, mediaType: 'hls' });
    return json({});
  });
}

const originalFetch = global.fetch;
beforeEach(() => {
  jest.useFakeTimers();
  mockSave.mockClear();
  mockRecords = {};
  mockStamp = null;
  mockUseControls = false;
  mockUrls = [];
  HTMLElement.prototype.scrollTo = jest.fn();
  HTMLElement.prototype.scrollIntoView = jest.fn();
  global.TextDecoder = TextDecoder;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockParams = new URLSearchParams('title=Fixture&year=2024&source=A&id=id');
  localStorage.clear();
  sessionStorage.clear();
  mockEvents = new Map();
  mockVideo = {
    paused: false,
    ended: false,
    seeking: false,
    currentTime: 0,
    videoWidth: 1280,
    videoHeight: 720,
    playbackRate: 1,
    duration: 1800,
    buffered: { length: 0 },
    readyState: 4,
  };
  mockHls = {
    on: (event, fn) => mockEvents.set(event, fn),
    stopLoad: jest.fn(),
    startLoad: jest.fn(),
    recoverMediaError: jest.fn(),
    levels: [],
  };
  mockPlayer = {
    hls: mockHls,
    video: mockVideo,
    duration: 1800,
    paused: false,
    get currentTime() {
      return mockVideo.currentTime;
    },
    set currentTime(value) {
      mockVideo.currentTime = value;
    },
    pause: jest.fn(),
    showResumeNotice: jest.fn(),
  };
  window.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  global.fetch = originalFetch;
});

it('T01 clicking next publishes B episode two after validating A and B', async () => {
  network({
    probe: (url, _, evidence) =>
      url.searchParams.get('url').includes('/A/2')
        ? json({ status: 'failed', hasError: true })
        : json(evidence),
  });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/A/1.m3u8');
  play();
  next();
  await tick(350);
  expect(currentUrl()).toContain('/B/2.m3u8');
});

it('T02 clicking next with optimization disabled keeps the selected source', async () => {
  localStorage.setItem('enableOptimization', 'false');
  network();
  render(React.createElement(PlayPage));
  await tick(350);
  next();
  await tick(350);
  expect(currentUrl()).toContain('/A/2.m3u8');
});

it('T04 expands a matching title whose first round lacks the requested episode', async () => {
  mockParams.set('index', '1');
  network({
    initial: [source('A', 1)],
    expand: () => stream([start(1), found(0, source('C'))]),
  });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/C/2.m3u8');
});

it('T05/T06/T10 streams C into a page with only A and B and confirms only after video advances', async () => {
  let recovery = false;
  let bProbe;
  let frames = 12;
  mockVideo.getVideoPlaybackQuality = () => ({
    totalVideoFrames: frames,
    droppedVideoFrames: 0,
  });
  network({
    expand: () =>
      stream([start(2), found(500, source('C')), found(20000, source('D'))]),
    probe: (url, options, evidence) => {
      if (recovery && url.searchParams.get('source') === 'B') {
        bProbe = options.signal;
        return never();
      }
      return json(evidence);
    },
  });
  render(React.createElement(PlayPage));
  await tick(0);
  expect(currentUrl()).toContain('/A/1.m3u8');
  play();
  mockVideo.currentTime = 70;
  recovery = true;
  fatal();
  await tick(499);
  expect(currentUrl()).toContain('/A/1.m3u8');
  await tick(1);
  expect(currentUrl()).toContain('/C/1.m3u8');
  emit(Hls.Events.FRAG_BUFFERED, {});
  await tick(1000);
  expect(screen.queryByText(/已恢复播放/)).toBeNull();
  play();
  await tick(250);
  expect(mockVideo.currentTime).toBe(70);
  mockVideo.currentTime = 71;
  await tick(250);
  expect(screen.queryByText(/已恢复播放/)).toBeNull();
  frames += 10;
  await tick(250);
  expect(screen.getByText(/已恢复播放/)).toBeInTheDocument();
  expect(bProbe.aborted).toBe(true);
});

it('T07/T18 ten slow candidates and simultaneous fatal events terminate by the original 18-second deadline', async () => {
  const initial = [
    source('A'),
    ...Array.from({ length: 10 }, (_, i) => source(`S${i}`)),
  ];
  const signals = [];
  network({
    initial,
    expand: never,
    probe: (url, options, evidence) => {
      if (url.searchParams.get('sample') !== '1') return json(evidence);
      signals.push(options.signal);
      return never();
    },
  });
  render(React.createElement(PlayPage));
  await tick(0);
  mockVideo.currentTime = 30;
  fatal();
  fatal();
  await tick(17999);
  expect(screen.queryByText(/恢复预算已用尽/)).toBeNull();
  await tick(1);
  expect(screen.getByText(/恢复预算已用尽/)).toBeInTheDocument();
  expect(signals.length).toBeLessThan(10);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
});

const selectSource = (name) => {
  fireEvent.click(screen.getByRole('button', { name: '换源' }));
  fireEvent.click(screen.getByText(name, { exact: true }));
};

it('T03 a manual B selection wins over delayed episode preference', async () => {
  let release;
  network({
    probe: (url, _, evidence) => {
      if (
        url.searchParams.get('sample') === '1' &&
        url.searchParams.get('url').includes('/A/2')
      ) {
        return new Promise((resolve) => {
          release = () => resolve(json(evidence));
        });
      }
      return json(evidence);
    },
  });
  render(React.createElement(PlayPage));
  await tick(0);
  next();
  await tick(0);
  expect(typeof release).toBe('function');
  selectSource('B');
  await tick(0);
  expect(currentUrl()).toContain('/B/2.m3u8');
  release();
  await tick(4000);
  expect(currentUrl()).toContain('/B/2.m3u8');
});

it('T08/T17 manual selection and a fast episode change cancel the original search and its error', async () => {
  let recovery = false;
  network({
    expand: never,
    probe: (url, _, evidence) =>
      recovery && url.searchParams.has('position') ? never() : json(evidence),
  });
  render(React.createElement(PlayPage));
  await tick(0);
  mockVideo.currentTime = 30;
  recovery = true;
  fatal();
  selectSource('B');
  await tick(0);
  expect(currentUrl()).toContain('/B/1.m3u8');
  next();
  fatal();
  await tick(0);
  expect(currentUrl()).toContain('/B/2.m3u8');
  play();
  for (let second = 0; second < 19; second += 1) {
    mockVideo.currentTime += 1;
    await tick(1000);
  }
  expect(screen.queryByText(/恢复预算已用尽/)).toBeNull();
  expect(currentUrl()).toContain('/B/2.m3u8');
});

it('T11 startup timeout on B tries C and repeated proxy fallback cannot renew the original deadline', async () => {
  network({ initial: [source('A'), source('B'), source('C')], expand: never });
  render(React.createElement(PlayPage));
  await tick(0);
  mockVideo.currentTime = 30;
  fatal();
  await tick(0);
  const first = currentUrl();
  expect(first).toMatch(/\/(B|C)\/1.m3u8$/);
  for (let second = 0; second < 7; second += 1) {
    fireEvent.click(screen.getByText('测试代理回退'));
    await tick(1000);
  }
  expect(currentUrl()).toContain(
    first.includes('/B/') ? '/C/1.m3u8' : '/B/1.m3u8',
  );
  play();
  await tick(250);
  mockVideo.currentTime = 31;
  await tick(250);
  expect(screen.getByText(/已恢复播放/)).toBeInTheDocument();
});

it('a search that never responds leaves no recovery overlay after the 18-second deadline', async () => {
  const initial = [source('A')];
  network({ initial, expand: never });
  render(React.createElement(PlayPage));
  await tick(0);
  mockVideo.currentTime = 30;
  fatal();
  await tick(18000);
  expect(screen.getByText(/恢复预算已用尽/)).toBeInTheDocument();
  expect(screen.queryByText('切换播放源...')).toBeNull();
});

it('T12 initialization expansion and background search consume a single 60-site budget', async () => {
  mockParams.set('index', '1');
  const offsets = [];
  const initial = [
    source('A', 1),
    ...Array.from({ length: 9 }, (_, i) => source('S' + i, 1)),
  ];
  network({
    initial,
    expand: (url) => {
      const offset = Number(url.searchParams.get('offset'));
      offsets.push(offset);
      return stream([
        start(Math.min(6, 50 - offset)),
        ...(offset ? [] : [found(0, source('C'))]),
      ]);
    },
  });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/C/2.m3u8');
  expect(offsets).toEqual([0, 6, 12, 18, 24, 30, 36, 42, 48]);
  expect(screen.getByText(/已搜索 60 站/)).toBeInTheDocument();
});

it('T13 the page search button continues past a quality pause', async () => {
  const offsets = [];
  network({
    initial: [source('A'), source('B'), source('C')],
    expand: (url) => {
      const offset = Number(url.searchParams.get('offset'));
      offsets.push(offset);
      return stream([start(offset ? 0 : 6), found(500)]);
    },
  });
  render(React.createElement(PlayPage));
  await tick(0);
  await tick(600);
  expect(offsets).toEqual([0]);
  expect(screen.getByText(/可靠备用 2/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '换源' }));
  fireEvent.click(screen.getByRole('button', { name: '搜索更多源' }));
  await tick(500);
  expect(offsets).toEqual([0, 6]);
});

it('T16 the page counts a shared fingerprint once and excludes unknown, cooling and expired evidence', async () => {
  const { recordSourceFailure } = require('../src/lib/player/source-cooldown');
  recordSourceFailure('Cooling', 180000);
  network({
    initial: ['A', 'B', 'Twin', 'Unknown', 'Cooling'].map((name) =>
      source(name),
    ),
    probe: (url, _, evidence) => {
      const name = url.searchParams.get('source');
      return json({
        ...evidence,
        mediaFingerprint: { Twin: 'B', Unknown: '' }[name] ?? name,
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(0);
  expect(screen.getByText(/可靠备用 1/)).toBeInTheDocument();
  jest.setSystemTime(Date.now() + 121000);
  fireEvent.click(screen.getByRole('button', { name: '换源' }));
  // An HLS playback sample publishes a fresh render while the old backup evidence expires.
  for (let second = 0; second < 6; second += 1) {
    mockVideo.currentTime += 1;
    await tick(1000);
  }
  expect(screen.getAllByText(/可靠备用 0/).length).toBeGreaterThan(0);
});

it('T14/T15 live main-fragment telemetry and recurrent stalls switch 1080p A to sustainable 720p B', async () => {
  network({
    probe: (url, _, evidence) =>
      json({
        ...evidence,
        quality: url.searchParams.get('source') === 'A' ? '1080p' : '720p',
      }),
  });
  render(React.createElement(PlayPage));
  await tick(0);
  play();
  mockVideo.videoHeight = 1080;
  mockVideo.currentTime = 30;
  mockHls.levels = [{ bitrate: 3500000 }];
  for (let second = 0; second < 32; second += 1) {
    if (currentUrl().includes('/B/')) break;
    emit(Hls.Events.FRAG_LOADED, {
      payload: new Uint8Array(128 * 1024),
      frag: {
        type: 'main',
        sn: second,
        level: 0,
        stats: {
          loaded: 128 * 1024,
          loading: { start: 0, end: 1000 },
        },
      },
    });
    if (second % 6 < 3) mockVideo.currentTime += 1;
    await tick(1000);
    if (second === 7) {
      expect(screen.getByText(/吞吐 128 KiB/)).toBeInTheDocument();
      expect(screen.getByText(/流畅 1 · 可靠备用/)).toBeInTheDocument();
      expect(currentUrl()).toContain('/A/');
    }
  }
  expect(currentUrl()).toContain('/B/1.m3u8');
});

it('initial preference publishes only the verified winner to the player', async () => {
  mockParams.set('prefer', 'true');
  network({
    probe: (url, _, evidence) =>
      url.searchParams.get('source') === 'A'
        ? json({ status: 'failed', hasError: true })
        : json(evidence),
  });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/B/1.m3u8');
  expect(
    global.fetch.mock.calls.some(
      ([path]) =>
        path.startsWith('/api/playback/resolve') &&
        decodeURIComponent(path).includes('/A/1.m3u8'),
    ),
  ).toBe(false);
});

it('T18 exhausted failed candidates stop loading before the emergency deadline', async () => {
  network({
    probe: (url, _, evidence) =>
      url.searchParams.get('source') === 'B'
        ? json({ status: 'failed', hasError: true })
        : json(evidence),
  });
  render(React.createElement(PlayPage));
  await tick(0);
  fatal();
  await tick(0);
  expect(screen.getByText(/没有可恢复的播放线路/)).toBeInTheDocument();
  expect(screen.queryByText('切换播放源...')).toBeNull();
  await tick(18000);
  expect(screen.queryByText(/恢复预算已用尽/)).toBeNull();
});

it('T04 a late first-round target episode supersedes a hung expansion', async () => {
  mockParams.set('index', '1');
  let expansionSignal;
  network({
    initial: [source('A', 1)],
    firstRound: () =>
      stream([start(2), found(0, source('A', 1)), found(4500, source('B'))]),
    expand: (_url, options) => {
      expansionSignal ||= options.signal;
      return never();
    },
  });
  render(React.createElement(PlayPage));
  await tick(4001);
  expect(expansionSignal.aborted).toBe(false);
  await tick(499);
  expect(currentUrl()).toContain('/B/2.m3u8');
  expect(expansionSignal.aborted).toBe(true);
});

it('a proxy failure switches to a verified backup without a raw browser retry', async () => {
  const a = source('A');
  const direct = a.episodes[0];
  const proxied = '/api/proxy/m3u8?url=' + encodeURIComponent(direct);
  a.episodes[0] = proxied;
  network({ initial: [a, source('B')] });
  render(React.createElement(PlayPage));
  await tick(0);
  expect(currentUrl()).toBe(proxied);
  fatal();
  await tick(0);
  expect(mockUrls).not.toContain(direct);
  expect(currentUrl()).toContain('/B/1.m3u8');
});

const historyAt900 = () => {
  mockRecords = {
    'A+id': {
      title: 'Fixture',
      year: '2024',
      index: 1,
      play_time: 900,
      total_time: 1800,
      save_time: Date.now(),
    },
  };
};
const update = (time, cycle = mockCycle) =>
  act(() => {
    mockVideo.currentTime = time;
    cycle.current.onTimeUpdate(time, mockVideo.duration);
  });
const expectRecord = (source, index, play_time) =>
  expect(mockSave).toHaveBeenLastCalledWith(
    source,
    'id',
    expect.objectContaining({ index, play_time, total_time: 1800 }),
  );
const episodeProbe = (url, _, evidence) =>
  url.searchParams.get('url').includes('/A/2')
    ? json({ status: 'failed', hasError: true })
    : json(evidence);

it.each([
  ['T19', 1200, 1800],
  ['T20', 1800, 1800],
  ['T21', 500, 3000],
])(
  '%s new episode preference starts at zero without old duration',
  async (_, time, duration) => {
    network({ probe: episodeProbe });
    render(React.createElement(PlayPage));
    await tick(350);
    play();
    const seek = jest.spyOn(mockPlayer, 'currentTime', 'set');
    mockPlayer.duration = mockVideo.duration = duration;
    mockVideo.currentTime = time;
    if (time === 1800) act(() => mockCycle.current.onAutoNext());
    else next();
    await tick(350);
    expect(currentUrl()).toContain('/B/2');
    mockPlayer.duration = mockVideo.duration = 1800;
    mockVideo.currentTime = 0;
    play();
    expect(mockVideo.currentTime).toBe(0);
    expect(seek).not.toHaveBeenCalled();
    expect(mockPlayer.showResumeNotice).not.toHaveBeenCalled();
    update(2);
    expectRecord('B', 2, 2);
  },
);

it('T22 history and same-episode manual switch seek to the intended time', async () => {
  historyAt900();
  network();
  render(React.createElement(PlayPage));
  await tick(350);
  play();
  expect(mockVideo.currentTime).toBe(900);
  update(1100);
  selectSource('B');
  await tick(0);
  mockVideo.currentTime = 0;
  play();
  expect(mockVideo.currentTime).toBe(1100);
  update(1101);
  expectRecord('B', 1, 1101);
});

it.each(['T23', 'T26'])(
  '%s pending preference rejects old progress and lifecycle writes',
  async (id) => {
    network({
      probe: (url, _, e) =>
        url.searchParams.get('url').includes('/2.') ? never() : json(e),
    });
    render(React.createElement(PlayPage));
    await tick(350);
    play();
    mockVideo.currentTime = 900;
    const old = mockCycle;
    next();
    await tick(0);
    expectRecord('A', 1, 900);
    mockSave.mockClear();
    update(900, old);
    if (id === 'T26') {
      jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
      fireEvent(window, new Event('beforeunload'));
    }
    expect(mockSave).not.toHaveBeenCalled();
  },
);

it.each(['T24', 'T25'])(
  '%s late callbacks from a previous player cannot save or advance',
  async (id) => {
    localStorage.setItem('enableOptimization', 'false');
    network({ initial: [source('A', 3)] });
    render(React.createElement(PlayPage));
    await tick(350);
    play();
    const old = mockCycle;
    const oldFatal = mockEvents.get(Hls.Events.ERROR);
    mockVideo.currentTime = 900;
    next();
    await tick(0);
    if (id === 'T24') {
      fireEvent.click(screen.getByText('测试第一集'));
      await tick(0);
    }
    const url = currentUrl();
    expect(url).toContain(id === 'T24' ? '/A/1' : '/A/2');
    mockSave.mockClear();
    act(() => {
      old.current.onLoadedData();
      old.current.onCanPlay();
      old.current.onPlaying();
    });
    update(900, old);
    act(() => {
      old.current.onError({ message: 'late' });
      old.current.onEnded();
      old.current.onAutoNext();
      oldFatal('', {
        fatal: true,
        type: Hls.ErrorTypes.NETWORK_ERROR,
        details: 'manifestLoadError',
      });
    });
    await tick(0);
    expect(mockSave).not.toHaveBeenCalled();
    expect(currentUrl()).toBe(url);
    expect(mockRecovery.current).toBeNull();
    mockVideo.currentTime = 0;
    play();
    update(3);
    act(() => mockCycle.current.onPause());
    expectRecord('A', id === 'T24' ? 1 : 2, 3);
  },
);

it.each(['T27', 'T28', 'T29', 'T30'])(
  '%s recovery preserves the intended episode position through startup',
  async (id) => {
    historyAt900();
    const probes = [];
    network({
      initial: ['A', 'B', 'C'].map((n) => source(n)),
      probe: (url, _, e) => {
        if (mockRecovery.current && url.searchParams.get('sample') === '1')
          probes.push([
            e.mediaFingerprint,
            Number(url.searchParams.get('position')),
          ]);
        return json(e);
      },
    });
    render(React.createElement(PlayPage));
    await tick(350);
    if (id === 'T30') {
      next();
      await tick(350);
      play();
      expect(mockVideo.currentTime).toBe(0);
      update(1);
      expectRecord('A', 2, 1);
      return;
    }
    if (id === 'T29') {
      play();
      update(1100);
    }
    const position = id === 'T29' ? 1100 : 900;
    fatal();
    await tick(0);
    expect(mockRecovery.current.originalPosition).toBe(position);
    expect(probes).toEqual([
      ['B', position],
      ['C', position],
    ]);
    expect(currentUrl()).toContain('/B/1');
    if (id === 'T28') {
      await tick(7000);
      expect(currentUrl()).toContain('/C/1');
      expect(mockRecovery.current.originalPosition).toBe(position);
    }
    mockVideo.currentTime = 0;
    play();
    expect(mockVideo.currentTime).toBe(position);
    await tick(250);
    update(position + 1);
    await tick(250);
    expect(screen.getByText(/已恢复播放/)).toBeInTheDocument();
    act(() => mockCycle.current.onPause());
    expectRecord(id === 'T28' ? 'C' : 'B', 1, position + 1);
  },
);

it.each(['T31', 'T32', 'T33', 'T34', 'T35'])(
  '%s saturated validation slots and incremental emergency search',
  async (id) => {
    const offsets = [],
      signals = [],
      events = [],
      slow = [];
    const reuse = id === 'T34';
    const initial = [
      'A',
      'B',
      'C',
      ...(id === 'T32' || id === 'T35'
        ? Array.from({ length: 8 }, (_, i) => 'slow' + i)
        : []),
    ].map((n) => source(n));
    let startTime;
    const stamp = (name) => events.push([name, performance.now() - startTime]);
    mockStamp = stamp;
    network({
      initial,
      expand: (url, options) => {
        offsets.push(url.searchParams.get('offset'));
        if (!reuse && startTime === undefined)
          return new Promise((resolve) =>
            setTimeout(() => resolve({ ok: false }), 50),
          );
        signals.push(options.signal);
        if (!reuse) stamp('search');
        if (id === 'T35') return never();
        const reader = stream([
          start(1),
          found(500, source('X')),
        ]).body.getReader();
        return {
          ok: true,
          body: {
            getReader: () => ({
              async read() {
                const chunk = await reader.read();
                if (
                  chunk.value &&
                  startTime !== undefined &&
                  performance.now() > startTime
                )
                  stamp('arrival');
                return chunk;
              },
            }),
          },
        };
      },
      probe: (url, options, e) => {
        if (url.searchParams.get('sample') !== '1') return json(e);
        if (e.mediaFingerprint === 'X') {
          stamp('validate');
          return {
            ok: true,
            json: async () => {
              stamp('response');
              return e;
            },
          };
        }
        slow.push(e.mediaFingerprint);
        signals.push(options.signal);
        return never();
      },
    });
    render(React.createElement(PlayPage));
    await tick(0);
    if (!reuse) await tick(100);
    const before = offsets.length;
    expect(before).toBeGreaterThan(0);
    play();
    mockVideo.currentTime = 70;
    startTime = performance.now();
    fatal();
    await tick(0);
    expect(mockRecovery.current.startedAt).toBe(startTime);
    expect(slow).toEqual(['B', 'C']);
    expect(offsets.length).toBe(before + (reuse ? 0 : 1));
    if (id === 'T35') {
      await tick(17999);
      expect(screen.queryByText(/恢复预算已用尽/)).toBeNull();
      await tick(1);
      expect(screen.getByText(/恢复预算已用尽/)).toBeInTheDocument();
      expect(signals.every((s) => s.aborted)).toBe(true);
      return;
    }
    await tick(500);
    expect(currentUrl()).toContain('/A/1');
    await tick(4499);
    expect(slow).toEqual(['B', 'C']);
    await tick(1);
    expect(mockRecovery.current.activeTarget).toMatchObject({
      source: 'X',
      position: 70,
      verifiedAt: Date.now(),
    });
    expect(currentUrl()).toContain('/X/1');
    mockVideo.currentTime = 0;
    play();
    expect(mockVideo.currentTime).toBe(70);
    await tick(250);
    update(71);
    await tick(250);
    expect(screen.getByText(/已恢复播放/)).toBeInTheDocument();
    stamp('confirmed');
    expect(events).toEqual([
      ...(reuse ? [] : [['search', 0]]),
      ['arrival', 500],
      ['validate', 5000],
      ['response', 5000],
      ['url', 5000],
      ['confirmed', 5500],
    ]);
    if (reuse) expect(offsets).toEqual(['0']);
  },
);

it.each(['unaligned', 'reload', 'seek', 'zero'])(
  'T27/T29 %s respects the last valid playback intent',
  async (mode) => {
    historyAt900();
    network();
    render(React.createElement(PlayPage));
    await tick(350);
    if (mode === 'unaligned') {
      act(() => mockCycle.current.onCanPlay());
      expect(mockVideo.currentTime).toBe(900);
      mockVideo.currentTime = 1;
      act(() => mockCycle.current.onPlaying());
      update(1);
      act(() => mockCycle.current.onPause());
      expect(mockSave).not.toHaveBeenCalled();
    } else {
      play();
      update(1100);
      if (mode !== 'reload')
        act(() => mockCycle.current.onUserSeek(mode === 'seek' ? 320 : 0));
      mockVideo.currentTime = mode === 'seek' ? 320 : 0;
      if (mode !== 'reload')
        act(() => mockCycle.current.onSeeked(mockVideo.currentTime));
    }
    const time = { unaligned: 900, reload: 1100, seek: 320, zero: 0 }[mode];
    fatal();
    await tick(0);
    expect(mockRecovery.current.originalPosition).toBe(time);
    expect(mockRecovery.current.activeTarget.position).toBe(time);
    mockVideo.currentTime = 0;
    play();
    expect(mockVideo.currentTime).toBe(time);
    await tick(250);
    update(time + 1);
    await tick(250);
    expect(screen.getByText(/已恢复播放/)).toBeInTheDocument();
  },
);

it('T28 failed mapped B cannot replace the historical timebase for C', async () => {
  historyAt900();
  network({
    initial: ['A', 'B', 'C'].map((n) => source(n)),
    probe: (_, __, e) =>
      json({ ...e, durationSeconds: e.mediaFingerprint === 'B' ? 1700 : 1750 }),
  });
  render(React.createElement(PlayPage));
  await tick(350);
  fatal();
  await tick(0);
  expect(currentUrl()).toContain('/B/1');
  mockPlayer.duration = mockVideo.duration = 1700;
  act(() => mockCycle.current.onCanPlay());
  expect(mockVideo.currentTime).toBe(800);
  const old = mockCycle;
  fatal();
  await tick(0);
  expect(currentUrl()).toContain('/C/1');
  expect(mockRecovery.current).toMatchObject({
    originalPosition: 900,
    originalDuration: 1800,
  });
  act(() => old.current.onPlaying());
  update(801, old);
  expect(mockSave).not.toHaveBeenCalled();
  mockPlayer.duration = mockVideo.duration = 1750;
  mockVideo.currentTime = 0;
  play();
  expect(mockVideo.currentTime).toBe(850);
  await tick(250);
  update(851);
  await tick(250);
  expect(screen.getByText(/已恢复播放/)).toBeInTheDocument();
});

const mediaEvent = (name, value, media = mockMedia) =>
  act(() => {
    media[name]?.(value);
  });
const advanceMedia = (currentTime) => {
  mockVideo.currentTime = currentTime;
  mediaEvent('onTimeUpdate', { currentTime });
};
const drag = (time) => {
  fireEvent.input(screen.getByLabelText('播放进度'), {
    target: { value: String(time) },
  });
  expect(mockVideo.currentTime).toBe(time);
  mockVideo.seeking = true;
  mediaEvent('onSeeking', time);
};
const settle = () => {
  mockVideo.seeking = false;
  mediaEvent('onSeeked', mockVideo.currentTime);
};
async function duringResume(mode = 'recovery', mapped = false) {
  mockUseControls = true;
  mockPlayer.state = mockPlayer;
  mockVideo.removeAttribute = jest.fn();
  mockPlayer.playbackRate = 1;
  mockPlayer.volume = 0.7;
  mockPlayer.provider = {
    video: mockVideo,
    instance: mockHls,
    onInstance: (fn) => fn(mockHls),
  };
  mockPlayer.subscribe = (fn) => {
    fn(mockPlayer);
    return () => {};
  };
  const probes = [];
  network({
    initial: ['A', 'B', 'C'].map((n) => source(n)),
    probe: (url, _, e) => {
      if (mockRecovery.current && url.searchParams.get('sample') === '1')
        probes.push([
          e.mediaFingerprint,
          Number(url.searchParams.get('position')),
        ]);
      return json({
        ...e,
        durationSeconds: mapped && e.mediaFingerprint === 'C' ? 1700 : 1800,
      });
    },
  });
  if (mode === 'history') historyAt900();
  const seeks = jest.spyOn(mockPlayer, 'currentTime', 'set');
  render(React.createElement(PlayPage));
  await tick(350);
  const old = mockMedia;
  if (mode !== 'history') {
    mediaEvent('onCanPlay');
    mediaEvent('onPlaying');
    advanceMedia(900);
    if (mode === 'manual') selectSource('B');
    else fatal();
    await tick(0);
    expect(currentUrl()).toContain('/B/1');
  }
  mockSave.mockClear();
  mockVideo.currentTime = 0;
  mediaEvent('onCanPlay');
  expect(mockVideo.currentTime).toBe(900);
  mockVideo.seeking = true;
  mediaEvent('onSeeking', 900);
  return { old, seeks, probes, transaction: mockRecovery.current };
}

it('T36 manual switch accepts the progress slider during the first seek', async () => {
  const { seeks } = await duringResume('manual');
  drag(300);
  settle();
  mediaEvent('onCanPlay');
  mediaEvent('onPlaying');
  advanceMedia(301);
  mediaEvent('onPause');
  expectRecord('B', 1, 301);
  selectSource('C');
  await tick(0);
  expect(currentUrl()).toContain('/C/1');
  mockVideo.currentTime = 0;
  mediaEvent('onCanPlay');
  expect(mockVideo.currentTime).toBe(301);
  expect(seeks.mock.calls.flat()).toEqual([900, 300, 301]);
});

it.each([
  ['T37', 300],
  ['T38', 0],
  ['T39', 120],
])(
  '%s latest seek wins during recovery and still requires advancing frames',
  async (id, time) => {
    const { transaction, seeks } = await duringResume();
    const deadline = transaction.deadline;
    let frames = 25;
    mockVideo.getVideoPlaybackQuality = () => ({ totalVideoFrames: frames });
    const steps = id === 'T39' ? [300, 600, 120] : [time];
    for (const step of steps) drag(step);
    mediaEvent('onSeeked', 900);
    settle();
    mediaEvent('onPlaying');
    mediaEvent('onCanPlay');
    if (id === 'T39') {
      mediaEvent('onSeeked', 600);
      mediaEvent('onSeeked', 300);
    }
    expect(mockVideo.currentTime).toBe(time);
    expect(seeks.mock.calls.flat()).toEqual([900, ...steps]);
    expect(mockRecovery.current).toBe(transaction);
    expect(transaction.deadline).toBe(deadline);
    expect(deadline - transaction.startedAt).toBe(18000);
    await tick(250);
    advanceMedia(time + 1);
    await tick(250);
    expect(mockRecovery.current).toBe(transaction);
    expect(mockSave).not.toHaveBeenCalled();
    frames++;
    advanceMedia(time + 2);
    await tick(250);
    expect(mockRecovery.current).toBeNull();
    expect(screen.getByText(/已恢复播放/)).toBeInTheDocument();
    expect(screen.queryByText('切换播放源...')).toBeNull();
    mediaEvent('onPause');
    expectRecord('B', 1, time + 2);
    expect(transaction.userSeek.position).toBe(time);
    expect(mockUrls).toEqual([
      source('A').episodes[0],
      source('B').episodes[0],
    ]);
    if (id === 'T38') {
      mockVideo.currentTime = 0;
      fatal();
      await tick(0);
      expect(mockRecovery.current.originalPosition).toBe(2);
    } else {
      await tick(7000);
      expect(currentUrl()).toContain('/B/1');
    }
  },
);

it('T40 failed B revalidates C at the user position and maps its duration', async () => {
  const { probes, transaction, seeks } = await duringResume('recovery', true);
  const deadline = transaction.deadline;
  drag(300);
  settle();
  await tick(350);
  fatal();
  await tick(0);
  expect(probes).toEqual([
    ['B', 900],
    ['C', 900],
    ['C', 300],
  ]);
  expect(mockRecovery.current).toBe(transaction);
  expect(transaction.deadline).toBe(deadline);
  expect(transaction.activeTarget.position).toBe(300);
  expect(currentUrl()).toContain('/C/1');
  mockPlayer.duration = mockVideo.duration = 1700;
  mockVideo.currentTime = 0;
  mediaEvent('onCanPlay');
  expect(mockVideo.currentTime).toBe(200);
  expect(seeks.mock.calls.flat()).toEqual([900, 300, 200]);
  mediaEvent('onPlaying');
  await tick(250);
  advanceMedia(201);
  await tick(250);
  expect(mockRecovery.current).toBeNull();
  mediaEvent('onPause');
  expect(mockSave).toHaveBeenLastCalledWith(
    'C',
    'id',
    expect.objectContaining({ index: 1, play_time: 201, total_time: 1700 }),
  );
});

it.each(['manual', 'recovery', 'history'])(
  'T41 %s automatic seek events alone cannot replace the target',
  async (mode) => {
    const { transaction } = await duringResume(mode);
    mockVideo.currentTime = 300;
    settle();
    mediaEvent('onPlaying');
    advanceMedia(301);
    await tick(500);
    advanceMedia(302);
    await tick(500);
    mediaEvent('onPause');
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockRecovery.current).toBe(transaction);
    expect(transaction?.userSeek).toBeUndefined();
    fatal();
    await tick(0);
    expect(mockRecovery.current.activeTarget.position).toBe(900);
  },
);

it('T42 retired media seek events cannot retarget B or release its recovery', async () => {
  const { old, transaction } = await duringResume();
  drag(300);
  settle();
  mediaEvent('onPlaying');
  mediaEvent('onSeeking', 700, old);
  mediaEvent('onSeeked', 700, old);
  mediaEvent('onTimeUpdate', { currentTime: 701 }, old);
  await tick(500);
  expect(mockSave).not.toHaveBeenCalled();
  expect(mockRecovery.current).toBe(transaction);
  expect(transaction.userSeek.position).toBe(300);
  advanceMedia(301);
  await tick(250);
  expect(mockRecovery.current).toBeNull();
  mediaEvent('onPause');
  expectRecord('B', 1, 301);
  expect(mockUrls).toHaveLength(2);
});

it('T37 keyboard takeover keeps B past the original target timeout', async () => {
  const { seeks } = await duringResume();
  fireEvent.keyDown(document, { key: 'ArrowLeft' });
  expect(mockVideo.currentTime).toBe(895);
  settle();
  mediaEvent('onPlaying');
  await tick(250);
  advanceMedia(896);
  await tick(6750);
  expect(currentUrl()).toContain('/B/1');
  expect(mockRecovery.current).toBeNull();
  mediaEvent('onPause');
  expectRecord('B', 1, 896);
  expect(seeks.mock.calls.flat()).toEqual([900, 895]);
});

it('T39 repeated input does not renew the 7000ms attempt or 18000ms deadline', async () => {
  const { transaction } = await duringResume();
  const deadline = transaction.deadline;
  for (const time of [300, 600, 120]) {
    await tick(2300);
    drag(time);
  }
  await tick(99);
  expect(currentUrl()).toContain('/B/1');
  await tick(1);
  expect(currentUrl()).toContain('/C/1');
  expect(mockRecovery.current).toBe(transaction);
  expect(transaction.deadline).toBe(deadline);
  expect(transaction.activeTarget.position).toBe(120);
});

it('T36 a paused manual target saves a completed user seek even before its first timeupdate', async () => {
  await duringResume('manual');
  settle();
  mediaEvent('onPlaying');
  mockVideo.paused = mockPlayer.paused = true;
  mediaEvent('onPause');
  drag(300);
  expect(mockSave).not.toHaveBeenCalled();
  settle();
  act(() => window.dispatchEvent(new Event('beforeunload')));
  expectRecord('B', 1, 300);
});

it('T37 a jump after the first sample cannot count as video advance', async () => {
  const { transaction } = await duringResume();
  settle();
  mediaEvent('onPlaying');
  await tick(250);
  drag(902);
  settle();
  await tick(250);
  expect(mockRecovery.current).toBe(transaction);
  advanceMedia(903);
  await tick(250);
  expect(mockRecovery.current).toBeNull();
  expect(currentUrl()).toContain('/B/1');
});

it('T38 zero overrides the previous seek even if B fails before the next frame', async () => {
  const { transaction, probes } = await duringResume();
  drag(0);
  settle();
  fatal();
  await tick(0);
  expect(transaction.activeTarget.position).toBe(0);
  expect(probes.at(-1)).toEqual(['C', 0]);
  expect(currentUrl()).toContain('/C/1');
  mediaEvent('onCanPlay');
  expect(mockVideo.currentTime).toBe(0);
});

it('T41 a history seek can be superseded but a reload at zero cannot replace the user checkpoint', async () => {
  const { seeks } = await duringResume('history');
  drag(300);
  settle();
  mediaEvent('onPlaying');
  advanceMedia(301);
  mockVideo.currentTime = 0;
  mediaEvent('onSeeking', 0);
  mediaEvent('onSeeked', 0);
  fatal();
  await tick(0);
  expect(mockRecovery.current.originalPosition).toBe(301);
  mediaEvent('onCanPlay');
  expect(seeks.mock.calls.flat()).toEqual([900, 300, 301]);
});

it('T42 late seek callbacks after an episode change cannot modify its new checkpoint', async () => {
  await duringResume();
  drag(300);
  const retired = mockMedia;
  fireEvent.keyDown(document, { key: 'n' });
  await tick(350);
  expect(mockRecovery.current).toBeNull();
  expect(currentUrl()).toContain('/B/2');
  mockVideo.seeking = false;
  mockVideo.currentTime = 0;
  mediaEvent('onCanPlay');
  mediaEvent('onPlaying');
  advanceMedia(6);
  mockSave.mockClear();
  mediaEvent('onSeeking', 300, retired);
  mediaEvent('onSeeked', 300, retired);
  mediaEvent('onTimeUpdate', { currentTime: 300 }, retired);
  expect(mockSave).not.toHaveBeenCalled();
  mediaEvent('onPause');
  expectRecord('B', 2, 6);
  mockVideo.currentTime = 0;
  selectSource('C');
  await tick(0);
  mediaEvent('onCanPlay');
  expect(currentUrl()).toContain('/C/2');
  expect(mockVideo.currentTime).toBe(6);
});

it('T38 a short Vidstack seekable window must not truncate the saved media duration after restart', async () => {
  await duringResume();
  drag(0);
  settle();
  mediaEvent('onPlaying');
  await tick(250);
  // After the seek, Vidstack exposes the available window while the
  // underlying VOD still reports its full duration.
  mockPlayer.duration = 1797;
  advanceMedia(1);
  await tick(250);
  expect(mockRecovery.current).toBeNull();
  mediaEvent('onPause');
  expectRecord('B', 1, 1);
});

it.each(['recovery', 'manual'])(
  'T38 %s reclaims zero if the media actually jumps back to the superseded automatic seek',
  async (mode) => {
    const { seeks, transaction } = await duringResume(mode);
    drag(0);
    settle();
    mediaEvent('onPlaying');
    advanceMedia(0.02);
    await tick(250);
    // Some HLS starts issue a second, real seek after the first playing.
    mockVideo.currentTime = 900;
    mockVideo.seeking = true;
    mediaEvent('onSeeking', 900);
    settle();
    expect(mockVideo.currentTime).toBe(0);
    expect(seeks.mock.calls.flat()).toEqual([900, 0, 0]);
    expect(mockSave).not.toHaveBeenCalled();
    settle();
    mediaEvent('onPlaying');
    await tick(250);
    expect(mockRecovery.current).toBe(transaction);
    advanceMedia(1);
    await tick(250);
    expect(mockRecovery.current).toBeNull();
    mediaEvent('onPause');
    expectRecord('B', 1, 1);
    expect(mockUrls).toHaveLength(2);
  },
);

it('an exact streamed match can start when the selected detail request hangs', async () => {
  network({
    firstRound: () =>
      stream([start(2), found(0, source('B')), found(800, source('A'))]),
  });
  const base = global.fetch;
  let pending;
  global.fetch = jest.fn((path, options) => {
    if (path.startsWith('/api/detail?')) {
      pending = options.signal;
      return never();
    }
    return base(path, options);
  });
  render(React.createElement(PlayPage));
  await tick(500);
  expect(mockUrls).toHaveLength(0);
  await tick(400);
  expect(currentUrl()).toContain('/A/1.m3u8');
  expect(pending.aborted).toBe(true);
});

it.each([0, 4])(
  'synthetic canplay with readyState %i and zero presented frames cannot disarm startup recovery',
  async (readyState) => {
    network();
    mockVideo.readyState = readyState;
    mockVideo.getVideoPlaybackQuality = () => ({
      totalVideoFrames: 1,
      droppedVideoFrames: 1,
    });
    render(React.createElement(PlayPage));
    await tick(0);
    act(() => mockCycle.current.onCanPlay());
    await tick(6999);
    expect(currentUrl()).toContain('/A/1.m3u8');
    await tick(2);
    expect(currentUrl()).toContain('/B/1.m3u8');
  },
);

it('a decoded frame after synthetic canplay clears the startup deadline', async () => {
  network();
  mockVideo.getVideoPlaybackQuality = () => ({
    totalVideoFrames: 0,
    droppedVideoFrames: 0,
  });
  render(React.createElement(PlayPage));
  await tick(0);
  act(() => mockCycle.current.onCanPlay());
  mockVideo.getVideoPlaybackQuality = () => ({
    totalVideoFrames: 1,
    droppedVideoFrames: 0,
  });
  update(0.5);
  mockVideo.paused = true;
  mockVideo.readyState = 1;
  await tick(13000);
  expect(currentUrl()).toContain('/A/1.m3u8');
  expect(mockRecovery.current).toBeNull();
});

it('the provider owns media recovery and a fatal 429 does not restart HLS', async () => {
  network();
  render(React.createElement(PlayPage));
  await tick(0);
  emit(Hls.Events.ERROR, {
    fatal: true,
    type: Hls.ErrorTypes.MEDIA_ERROR,
    details: 'bufferAppendError',
  });
  expect(mockHls.recoverMediaError).not.toHaveBeenCalled();
  emit(Hls.Events.ERROR, {
    fatal: true,
    type: Hls.ErrorTypes.NETWORK_ERROR,
    details: 'fragLoadError',
    response: { code: 429 },
  });
  await tick(0);
  expect(mockHls.startLoad).not.toHaveBeenCalled();
  expect(currentUrl()).toContain('/B/1.m3u8');
});

it('a single rendition with a missing VOD init fragment does not retry inside hls.js', async () => {
  network();
  render(React.createElement(PlayPage));
  await tick(0);
  mockHls.levels = [{}];
  mockHls.latestLevelDetails = { live: false };
  const failure = {
    fatal: false,
    type: Hls.ErrorTypes.NETWORK_ERROR,
    details: 'fragLoadError',
    frag: { type: 'main', sn: 'initSegment' },
    response: { code: 404 },
  };
  emit(Hls.Events.ERROR, { ...failure, response: { code: 502 } });
  // The user already moved to 5s when the request for 12s failed.
  mockVideo.currentTime = 5;
  emit(Hls.Events.ERROR, {
    ...failure,
    frag: { type: 'main', sn: 12, start: 12, duration: 1 },
  });

  expect(mockHls.stopLoad).not.toHaveBeenCalled();
  emit(Hls.Events.ERROR, failure);
  await tick(0);
  expect(mockHls.stopLoad).toHaveBeenCalled();
  expect(currentUrl()).toContain('/B/1.m3u8');
});

it('a long first segment making byte progress with no backup gets one bounded chance to finish', async () => {
  network({ initial: [source('A')] });
  mockVideo.readyState = 0;
  const stats = { loaded: 10000 };
  mockHls.inFlightFragments = {
    main: { state: 'FRAG_LOADING', frag: { stats } },
  };
  render(React.createElement(PlayPage));
  await tick(7100);
  stats.loaded = 20000;
  await tick(5900);
  expect(currentUrl()).toContain('/A/1.m3u8');
  expect(mockRecovery.current).toBeNull();
  mockVideo.readyState = 4;
  act(() => mockCycle.current.onLoadedData());
  await tick(4000);
  expect(currentUrl()).toContain('/A/1.m3u8');
  expect(mockRecovery.current).toBeNull();
});
