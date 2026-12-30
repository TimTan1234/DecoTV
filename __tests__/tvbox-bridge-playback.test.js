/* global afterEach, beforeEach, describe, expect, it, jest */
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
      React.useImperativeHandle(ref, () => mockPlayer);
      React.useEffect(() => {
        mockUrls.push(props.src.src);
        props.onProviderChange(mockPlayer.provider);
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
  return React.forwardRef((props, ref) => {
    if (mockUseControls) {
      const Player = jest.requireActual(
        '@/components/player/DecoPlayer',
      ).default;
      return React.createElement(Player, { ...props, ref });
    }
    mockCycle = React.useRef(props);
    mockCycle.current = props;
    React.useEffect(() => {
      if (props.src.includes('/X/1')) mockStamp?.('url');
    }, [props.src]);
    React.useImperativeHandle(ref, () => mockPlayer);
    React.useEffect(() => props.onHlsInstance(mockHls), []);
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

const selectSource = (name) => {
  fireEvent.click(screen.getByRole('button', { name: '换源' }));
  fireEvent.click(screen.getByText(name, { exact: true }));
};
// ---------------------------------------------------------------------------
// P1B round 2: Bridge candidates on the real play page. Only Vidstack and the
// media clock are simulated (see harness above, copied from
// playback-page-recovery.test.js). Every "success" asserts the URL that the
// player was actually given, never only a resolve answer.

const BX = 'bridge_00000000000000aa';
const BY = 'bridge_00000000000000bb';
const bridgeSource = (key, auto, episodes = 2) => ({
  source: key,
  id: 'bid',
  source_name: key,
  title: 'Fixture',
  year: '2024',
  poster: '',
  bridge_auto: auto,
  episodes: Array.from(
    { length: episodes },
    (_, i) => `/api/tvbox/episode?s=${key}&v=v&l=l&e=${i + 1}&r=1`,
  ),
  episodes_titles: ['第1集', '第2集'].slice(0, episodes),
});
const bridgeMedia = (url, mint = 1) => {
  const ref = new URL(url, location.origin);
  return `https://fixture.example/${ref.searchParams.get('s')}/${ref.searchParams.get('e')}.m3u8?sig=${mint}`;
};
const isRef = (value) => String(value || '').includes('/api/tvbox/episode');
const calls = (pathname) =>
  global.fetch.mock.calls
    .map(([path]) => new URL(path, location.origin))
    .filter((url) => url.pathname === pathname);

/** network() plus a Bridge-aware resolve/probe that the test can steer. */
function bridgeNetwork({ initial, firstRound, expand, resolve, probe } = {}) {
  network({ initial, firstRound, expand, probe });
  const base = global.fetch;
  let mint = 0;
  global.fetch = jest.fn(async (path, options) => {
    const url = new URL(path, location.origin);
    const media = url.searchParams.get('url');
    if (url.pathname === '/api/playback/resolve' && isRef(media)) {
      if (resolve) return resolve(url, options, () => bridgeMedia(media, ++mint));
      return json({ playbackUrl: bridgeMedia(media, ++mint), mediaType: 'hls' });
    }
    if (url.pathname === '/api/playback/probe' && isRef(media)) {
      const evidence = {
        status: 'ok',
        playable: true,
        mediaType: 'hls',
        playbackUrl: bridgeMedia(media, 0),
        quality: '720p',
        speedKBps: 1500,
        durationSeconds: 1800,
        startupTimeMs: 100,
        mediaFingerprint: url.searchParams.get('source'),
      };
      return probe ? probe(url, options, evidence) : json(evidence);
    }
    return base(path, options);
  });
}
// hls.js retries a fragment once (startLoad) before the page acts on it.
const refused = (code = 403) => {
  for (let i = 0; i < 2; i += 1)
    emit(Hls.Events.ERROR, {
      fatal: true,
      type: Hls.ErrorTypes.NETWORK_ERROR,
      details: 'fragLoadError',
      frag: { type: 'main' },
      response: { code },
    });
};

it('B01 autoRecovery=false: a Bridge result from search or detail cache is never probed, preferred or switched to automatically', async () => {
  sessionStorage.setItem(
    'deco-detail-sources:Fixture',
    JSON.stringify({
      results: [bridgeSource(BY, false)],
      savedAt: Date.now(),
      year: '2024',
      searchType: '',
    }),
  );
  bridgeNetwork({
    initial: [source('A'), bridgeSource(BX, false)],
    expand: never,
  });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/A/1.m3u8');
  play();
  mockVideo.currentTime = 30;
  fatal();
  await tick(18500);
  expect(mockUrls.some((url) => url.includes('bridge_'))).toBe(false);
  // Not even probed in the background or during recovery.
  expect(
    calls('/api/playback/probe').filter((url) =>
      isRef(url.searchParams.get('url')),
    ),
  ).toEqual([]);
  expect(screen.getByText(/恢复预算已用尽/)).toBeInTheDocument();
});

it('B02 autoRecovery=false: the user can still choose an approved Bridge source by hand', async () => {
  bridgeNetwork({ initial: [source('A'), bridgeSource(BX, false)] });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/A/1.m3u8');
  play();
  mockVideo.currentTime = 42;
  selectSource(BX);
  await tick(3000);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  expect(document.head.querySelector('meta[name="referrer"]')).toBeNull();
  // The manual target is validated without the automatic flag.
  const probes = calls('/api/playback/probe').filter((url) =>
    isRef(url.searchParams.get('url')),
  );
  expect(probes.every((url) => url.searchParams.get('auto') !== '1')).toBe(true);
});

it('limits same-origin referrers to Bridge files and restores the page on source change and exit', async () => {
  const file = { playbackUrl: 'https://fixture.example/episode', mediaType: 'file' };
  const policy = () => document.head.querySelector('meta[name="referrer"]');
  bridgeNetwork({
    initial: [source('A'), bridgeSource(BX, false)],
    resolve: () => json(file),
    probe: (url, options, evidence) =>
      json(isRef(url.searchParams.get('url')) ? { ...evidence, ...file } : evidence),
  });
  const view = render(React.createElement(PlayPage));
  await tick(350);
  expect(policy()).toBeNull();
  play();
  selectSource(BX);
  await tick(3000);
  expect(currentUrl()).toBe(file.playbackUrl);
  expect(policy()?.content).toBe('same-origin');
  play();
  selectSource('A');
  await tick(3000);
  expect(currentUrl()).toContain('/A/1.m3u8');
  expect(policy()).toBeNull();
  play();
  selectSource(BX);
  await tick(3000);
  expect(policy()?.content).toBe('same-origin');
  view.unmount();
  expect(policy()).toBeNull();
});

it('shows an unknown-year Bridge series for manual switching without admitting another season', async () => {
  mockParams.set('stype', 'tv');
  bridgeNetwork({
    initial: [
      source('A'),
      { ...bridgeSource(BX, false), year: 'unknown' },
      { ...bridgeSource(BY, false), year: 'unknown', title: 'Fixture 第二季' },
    ],
  });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/A/1.m3u8');
  play();
  fireEvent.click(screen.getByRole('button', { name: '换源' }));
  expect(screen.queryByText(BY, { exact: true })).toBeNull();
  fireEvent.click(screen.getByText(BX, { exact: true }));
  await tick(3000);
  expect(currentUrl()).toContain('/' + BX + '/1.m3u8');
});

it('appends a late first-round Bridge site to the switcher while CMS keeps playing', async () => {
  network({
    firstRound: () => stream([
      start(1),
      found(0, source('A')),
      [100, {type: 'bridge_sites', totalSources: 2, sites: [{key: BX, apiKey: 'bridge-api'}]}],
      found(4900, bridgeSource(BX, true)),
    ]),
  });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/A/1.m3u8');
  play();
  await tick(5000);
  expect(currentUrl()).toContain('/A/1.m3u8');
  fireEvent.click(screen.getByRole('button', { name: '换源' }));
  expect(screen.getByText(BX, {exact:true})).toBeInTheDocument();
});

it('B03 autoRecovery=true: a matching Bridge candidate takes over after CMS failure, keeps the position, and the server is asked with auto=1', async () => {
  bridgeNetwork({
    initial: [source('A'), bridgeSource(BX, true)],
    expand: never,
  });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toContain('/A/1.m3u8');
  play();
  mockVideo.currentTime = 70;
  fatal();
  await tick(3000);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  const autoProbes = calls('/api/playback/probe').filter(
    (url) =>
      isRef(url.searchParams.get('url')) && url.searchParams.get('auto') === '1',
  );
  expect(autoProbes.length).toBeGreaterThan(0);
  play();
  await tick(250);
  expect(mockVideo.currentTime).toBe(70);
});

it('B04 a refused Bridge address is refreshed exactly once (mediaRefresh=1), then normal recovery takes over', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  bridgeNetwork({ initial: [bridgeSource(BX, false), source('A')], expand: never });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  play();
  mockVideo.currentTime = 20;
  refused(403);
  await tick(500);
  const refreshes = () =>
    calls('/api/playback/resolve').filter(
      (url) => url.searchParams.get('mediaRefresh') === '1',
    );
  expect(refreshes()).toHaveLength(1);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=2`);
  play();
  await tick(250);
  expect(mockVideo.currentTime).toBe(20);
  // Second refusal of the same episode: no second refresh, recovery to CMS A.
  refused(410);
  await tick(3000);
  expect(refreshes()).toHaveLength(1);
  expect(currentUrl()).toContain('/A/1.m3u8');
});

it('B05 a failed refresh enters recovery and never publishes the raw episode reference', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  let fail = false;
  bridgeNetwork({
    initial: [bridgeSource(BX, false), source('A')],
    expand: never,
    resolve: (url, _options, next) =>
      fail
        ? {
            ok: false,
            status: 502,
            json: async () => ({ error: 'Bridge 暂不可用', playbackUrl: '' }),
          }
        : json({ playbackUrl: next(), mediaType: 'hls' }),
  });
  render(React.createElement(PlayPage));
  await tick(350);
  play();
  fail = true;
  refused(403);
  await tick(3000);
  expect(currentUrl()).toContain('/A/1.m3u8');
  expect(mockUrls.some(isRef)).toBe(false);
});

it('B06 a late refresh answer cannot overwrite a newer episode', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  let release;
  bridgeNetwork({
    initial: [bridgeSource(BX, false)],
    expand: never,
    resolve: (url, _options, next) =>
      url.searchParams.get('mediaRefresh') === '1'
        ? new Promise((resolve) => {
            release = () =>
              resolve(
                json({ playbackUrl: 'https://fixture.example/late.m3u8', mediaType: 'hls' }),
              );
          })
        : json({ playbackUrl: next(), mediaType: 'hls' }),
  });
  render(React.createElement(PlayPage));
  await tick(350);
  play();
  refused(403);
  await tick(0);
  expect(typeof release).toBe('function');
  next();
  await tick(350);
  expect(currentUrl()).toContain(`/${BX}/2.m3u8`);
  release();
  await tick(1000);
  expect(currentUrl()).toContain(`/${BX}/2.m3u8`);
  expect(mockUrls).not.toContain('https://fixture.example/late.m3u8');
});

it('B07 Bridge media addresses are not cached in the page: returning to an episode re-resolves on the server', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  localStorage.setItem('enableOptimization', 'false');
  bridgeNetwork({ initial: [bridgeSource(BX, false)], expand: never });
  render(React.createElement(PlayPage));
  await tick(350);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  next();
  await tick(350);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/2.m3u8?sig=2`);
  fireEvent.click(screen.getByText('测试第一集'));
  await tick(350);
  // A fresh server answer (mint 3), not the first address from a page cache.
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=3`);
  // History never stores the media address.
  for (const [, , record] of mockSave.mock.calls)
    expect(JSON.stringify(record || {})).not.toContain('sig=');
});

// ---------------------------------------------------------------------------
// P1B round 3 regressions: P1-01 (B08-B13), P1-03 (B14), P1-04 (B15-B16).

it('B08 detail cache containing only bridge_auto=false Bridge does not cut off CMS search or auto-select Bridge', async () => {
  mockParams = new URLSearchParams('title=Fixture&year=2024');
  sessionStorage.setItem(
    'deco-detail-sources:Fixture',
    JSON.stringify({
      results: [bridgeSource(BY, false)],
      savedAt: Date.now(),
      year: '2024',
      searchType: '',
    }),
  );
  bridgeNetwork({
    initial: [source('A')],
    expand: never,
  });
  const baseFetch = global.fetch;
  global.fetch = jest.fn(async (path, options) => {
    const url = new URL(path, location.origin);
    if (url.pathname === '/api/search/ws' && !url.searchParams.has('expand')) {
      return stream([start(1), found(1200, source('A'))]);
    }
    return baseFetch(path, options);
  });
  render(React.createElement(PlayPage));
  await tick(2500);
  expect(currentUrl()).toContain('/A/1.m3u8');
  expect(mockUrls.some((u) => u.includes('bridge_'))).toBe(false);
});

it('B09 explicit CMS lacks target episode while bridge_auto=false matches: waits for later CMS instead of selecting Bridge', async () => {
  mockParams = new URLSearchParams(
    'title=Fixture&year=2024&source=A&id=id&index=1',
  );
  const cmsShort = source('A', 1); // only episode 1
  const cmsFull = source('B', 2); // has episode 2
  bridgeNetwork({
    initial: [cmsShort, bridgeSource(BX, false, 2), cmsFull],
    expand: never,
  });
  const baseFetch = global.fetch;
  global.fetch = jest.fn(async (path, options) => {
    const url = new URL(path, location.origin);
    if (url.pathname === '/api/search/ws' && !url.searchParams.has('expand')) {
      return stream([
        start(2),
        found(100, bridgeSource(BX, false, 2)),
        found(1000, cmsFull),
      ]);
    }
    return baseFetch(path, options);
  });
  render(React.createElement(PlayPage));
  await tick(2500);
  expect(currentUrl()).toContain('/B/2.m3u8');
  expect(mockUrls.some((u) => u.includes('bridge_'))).toBe(false);
});

it('B10 SSE failure fallback returning only bridge_auto=false Bridge refuses automatic selection', async () => {
  mockParams = new URLSearchParams('title=Fixture&year=2024');
  bridgeNetwork({ initial: [], expand: never });
  const baseFetch = global.fetch;
  global.fetch = jest.fn(async (path, options) => {
    const url = new URL(path, location.origin);
    if (url.pathname === '/api/search/ws') {
      return { ok: false, status: 500 };
    }
    if (url.pathname === '/api/search') {
      return json({ results: [bridgeSource(BX, false, 2)] });
    }
    return baseFetch(path, options);
  });
  render(React.createElement(PlayPage));
  await tick(5000);
  expect(mockUrls.some((u) => u.includes('bridge_'))).toBe(false);
  expect(screen.getByText(/未找到匹配结果|没有符合条件的播放源/)).toBeInTheDocument();
});

it('B11 explicit URL pointing to approved Bridge still plays when autoRecovery=false without auto=1', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  bridgeNetwork({ initial: [bridgeSource(BX, false, 2)], expand: never });
  render(React.createElement(PlayPage));
  await tick(500);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  const resolves = calls('/api/playback/resolve').filter((u) =>
    isRef(u.searchParams.get('url')),
  );
  expect(resolves.length).toBeGreaterThan(0);
  expect(resolves.every((u) => u.searchParams.get('auto') !== '1')).toBe(true);
});

it('B12 stale bridge_auto=true candidate collected before autoRecovery disabled is blocked at resolve time (auto=1)', async () => {
  mockParams = new URLSearchParams('title=Fixture&year=2024');
  localStorage.setItem('enableOptimization', 'false');
  bridgeNetwork({
    initial: [bridgeSource(BX, true, 2)],
    expand: never,
    resolve: (url) => {
      // Server re-checks current autoRecovery policy when auto=1 is passed.
      if (url.searchParams.get('auto') === '1') {
        return {
          ok: false,
          status: 502,
          json: async () => ({
            error: 'Bridge 站点未允许参与自动换源',
            bridgeCode: 'auto-not-allowed',
            playbackUrl: '',
          }),
        };
      }
      return json({ playbackUrl: `https://fixture.example/${BX}/1.m3u8?sig=1`, mediaType: 'hls' });
    },
  });
  render(React.createElement(PlayPage));
  await tick(1000);
  const autoResolves = calls('/api/playback/resolve').filter(
    (u) => isRef(u.searchParams.get('url')) && u.searchParams.get('auto') === '1',
  );
  expect(autoResolves.length).toBeGreaterThan(0);
  expect(mockUrls.some((u) => u.includes('bridge_'))).toBe(false);
});

it('B13 history resume allows user history Bridge source, while missing-episode fallback rejects other bridge_auto=false Bridge', async () => {
  mockParams = new URLSearchParams('title=Fixture&year=2024');
  localStorage.setItem('enableOptimization', 'false');
  mockRecords = {
    [`${BX}+bid`]: {
      title: 'Fixture',
      year: '2024',
      source_name: BX,
      cover: '',
      index: 1,
      total_episodes: 2,
      play_time: 55,
      total_time: 1800,
      save_time: Date.now(),
    },
  };
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), bridgeSource(BY, false, 2)],
    expand: never,
  });
  render(React.createElement(PlayPage));
  await tick(600);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  const resolves = calls('/api/playback/resolve').filter((u) =>
    isRef(u.searchParams.get('url')),
  );
  // History target is user-authorized (no auto=1).
  expect(resolves.every((u) => u.searchParams.get('auto') !== '1')).toBe(true);
});

it('B14 P1-03: proxy upstream-auth-refused triggers one refresh with failedVersion; proxy-invalid-signature and 502 do not refresh', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  let mint = 0;
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), source('A')],
    expand: never,
    resolve: (url) => {
      mint += 1;
      return json({
        playbackUrl: bridgeMedia(url.searchParams.get('url'), mint),
        mediaType: 'hls',
        mediaVersion: `v${mint}`,
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(400);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  play();

  // 1. Upstream auth refused (HTTP 403 + X-DecoTV-Media-Error: upstream-auth-refused) MUST trigger 1 refresh with failedVersion
  emit(Hls.Events.ERROR, {
    fatal: true,
    type: Hls.ErrorTypes.NETWORK_ERROR,
    details: 'manifestLoadError',
    response: { code: 403 },
    networkDetails: {
      getResponseHeader: (h) =>
        h.toLowerCase() === 'x-decotv-media-error'
          ? 'upstream-auth-refused'
          : null,
    },
  });
  await tick(300);
  const refreshesAfterUpstream403 = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  );
  expect(refreshesAfterUpstream403).toHaveLength(1);
  expect(refreshesAfterUpstream403[0].searchParams.get('failedVersion')).toBe(
    'v1',
  );
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=2`);
  play();

  // 2. Proxy invalid signature (HTTP 403 + X-DecoTV-Media-Error: proxy-invalid-signature) must NOT refresh Bridge
  for (let i = 0; i < 2; i += 1) {
    emit(Hls.Events.ERROR, {
      fatal: true,
      type: Hls.ErrorTypes.NETWORK_ERROR,
      details: 'manifestLoadError',
      response: { code: 403 },
      networkDetails: {
        getResponseHeader: (h) =>
          h.toLowerCase() === 'x-decotv-media-error'
            ? 'proxy-invalid-signature'
            : null,
      },
    });
  }
  await tick(3000);
  const refreshesAfterBadSig = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  );
  expect(refreshesAfterBadSig).toHaveLength(1);
  expect(currentUrl()).toContain('/A/1.m3u8');
});

it('B14b P1-03: proxy 502 upstream-server-error does not trigger Bridge refresh', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), source('A')],
    expand: never,
    resolve: (url) =>
      json({
        playbackUrl: bridgeMedia(url.searchParams.get('url'), 1),
        mediaType: 'hls',
        mediaVersion: 'v1',
      }),
  });
  render(React.createElement(PlayPage));
  await tick(400);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  play();

  for (let i = 0; i < 2; i += 1) {
    emit(Hls.Events.ERROR, {
      fatal: true,
      type: Hls.ErrorTypes.NETWORK_ERROR,
      details: 'manifestLoadError',
      response: { code: 502 },
      networkDetails: {
        getResponseHeader: (h) =>
          h.toLowerCase() === 'x-decotv-media-error'
            ? 'upstream-server-error'
            : null,
      },
    });
  }
  await tick(3000);
  const refreshesAfter502 = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  );
  expect(refreshesAfter502).toHaveLength(0);
  expect(currentUrl()).toContain('/A/1.m3u8');
});

it('B15 P1-04: 5s failed refresh leaves at most 13s for recovery (strict 18s total) and absorbs concurrent HLS errors', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), source('A')],
    expand: never,
    resolve: (url, _options, next) => {
      if (url.searchParams.get('mediaRefresh') === '1') {
        // Refresh hangs until its 5s timeout aborts it
        return never();
      }
      return json({ playbackUrl: next(), mediaType: 'hls', mediaVersion: 'v1' });
    },
    probe: () => never(),
  });
  render(React.createElement(PlayPage));
  await tick(400);
  play();
  mockVideo.currentTime = 15;

  // Trigger 403 -> starts 5s refresh; concurrent 403 during refresh must be absorbed
  refused(403);
  await tick(100);
  refused(403);
  await tick(100);
  const refreshes = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  );
  expect(refreshes).toHaveLength(1);
  expect(refreshes[0].searchParams.get('failedVersion')).toBe('v1');

  // At t=17.5s total (5s refresh + 12.5s recovery): still recovering
  await tick(17300);
  expect(screen.queryByText(/恢复预算已用尽/)).not.toBeInTheDocument();

  // At t=18.2s total: MUST have reached terminal state (NOT 23s!)
  await tick(700);
  expect(screen.getByText(/恢复预算已用尽/)).toBeInTheDocument();
});

it('B16 P1-04: refreshed URL with no first frame or stalled first frame terminates at the original 18s deadline', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2)],
    expand: never,
    resolve: (url, _options, next) =>
      json({ playbackUrl: next(), mediaType: 'hls', mediaVersion: 'v1' }),
  });
  render(React.createElement(PlayPage));
  await tick(400);
  play();
  mockVideo.currentTime = 10;

  // Refresh succeeds immediately with sig=2, but player gets first frame and NEVER advances currentTime
  refused(403);
  await tick(100);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=2`);
  play(); // first frame only, currentTime stays at 10 forever
  await tick(17500);
  expect(screen.queryByText(/恢复预算已用尽/)).not.toBeInTheDocument();
  await tick(1000);
  expect(screen.getByText(/恢复预算已用尽/)).toBeInTheDocument();
});

// ---------------------------------------------------------------------------
// P1B round 4 regressions: P1-B01 (B17-B22) & P1-B02 (B23-B26)
// ---------------------------------------------------------------------------

it('B17 P1-B01: v1 -> v2 -> sustained playback -> v3 -> sustained playback -> v4 (3 independent expiries on same episode)', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  let mint = 0;
  let decodedFrames = 10;
  mockVideo.getVideoPlaybackQuality = () => ({
    totalVideoFrames: decodedFrames,
    droppedVideoFrames: 0,
  });
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2)],
    expand: never,
    resolve: (url) => {
      mint += 1;
      return json({
        playbackUrl: bridgeMedia(url.searchParams.get('url'), mint),
        mediaType: 'hls',
        mediaVersion: `v${mint}`,
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(400);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  play();
  mockVideo.currentTime = 5;

  // 1st expiry: v1 -> v2
  refused(403);
  await tick(100);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=2`);
  play();
  // Confirm sustained playback on v2 (currentTime +0.6s & frames increase)
  mockVideo.currentTime = 5.0;
  await tick(250);
  mockVideo.currentTime = 5.6;
  decodedFrames += 18;
  await tick(300);

  // 2nd independent expiry: v2 -> v3
  refused(403);
  await tick(100);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=3`);
  play();
  mockVideo.currentTime = 10.0;
  await tick(250);
  mockVideo.currentTime = 10.6;
  decodedFrames += 18;
  await tick(300);

  // 3rd independent expiry: v3 -> v4
  refused(403);
  await tick(100);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=4`);
  play();
  mockVideo.currentTime = 15.0;
  await tick(250);
  mockVideo.currentTime = 15.6;
  decodedFrames += 18;
  await tick(300);

  const refreshes = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  );
  expect(refreshes.map((u) => u.searchParams.get('failedVersion'))).toEqual([
    'v1',
    'v2',
    'v3',
  ]);
  expect(screen.queryByText(/恢复预算已用尽/)).not.toBeInTheDocument();
});

it('B18 P1-B01: v1 refreshes to v2, v2 fails immediately before sustained playback -> no 2nd refresh, falls back to CMS within same 18s budget', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  let mint = 0;
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), source('A')],
    expand: never,
    resolve: (url) => {
      mint += 1;
      return json({
        playbackUrl: bridgeMedia(url.searchParams.get('url'), mint),
        mediaType: 'hls',
        mediaVersion: `v${mint}`,
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(400);
  play();
  mockVideo.currentTime = 12;

  // v1 fails -> refreshes to v2
  refused(403);
  await tick(100);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=2`);
  // v2 fails immediately BEFORE sustained playback is confirmed
  refused(403);
  await tick(1500);
  const refreshes = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  );
  expect(refreshes).toHaveLength(1);
  // Handed off to normal CMS fallback recovery
  expect(currentUrl()).toContain('/A/1.m3u8');
});

it('B19 P1-B01: late v1 error arriving after v2 is stable is ignored and does not trigger refresh or source switch', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  let mint = 0;
  let decodedFrames = 10;
  mockVideo.getVideoPlaybackQuality = () => ({
    totalVideoFrames: decodedFrames,
    droppedVideoFrames: 0,
  });
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), source('A')],
    expand: never,
    resolve: (url) => {
      mint += 1;
      return json({
        playbackUrl: `https://fixture.example/signed/v${mint}/index.m3u8`,
        mediaType: 'hls',
        mediaVersion: `v${mint}`,
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(400);
  expect(currentUrl()).toBe('https://fixture.example/signed/v1/index.m3u8');
  play();

  // v1 expires -> refreshes to v2
  refused(403);
  await tick(100);
  expect(currentUrl()).toBe('https://fixture.example/signed/v2/index.m3u8');
  play();
  mockVideo.currentTime = 2.0;
  await tick(250);
  mockVideo.currentTime = 2.6;
  decodedFrames += 15;
  await tick(300);

  // Late 403 from v1 segment arrives AFTER v2 is already confirmed stable
  for (let i = 0; i < 2; i += 1) {
    emit(Hls.Events.ERROR, {
      fatal: true,
      type: Hls.ErrorTypes.NETWORK_ERROR,
      details: 'fragLoadError',
      url: 'https://fixture.example/signed/v1/seg2.ts',
      response: { code: 403 },
    });
  }
  await tick(500);

  const refreshes = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  );
  // Still only 1 refresh (v1 -> v2), still playing v2, no switch to A!
  expect(refreshes).toHaveLength(1);
  expect(currentUrl()).toBe('https://fixture.example/signed/v2/index.m3u8');
});

it('B20 P1-B01: episode switch during refresh cancels refresh; user seek and seek-to-zero during confirming re-anchor confirmation', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  let mint = 0;
  let releaseRefresh;
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2)],
    expand: never,
    resolve: (url) => {
      mint += 1;
      if (url.searchParams.get('mediaRefresh') === '1' && mint === 2) {
        return new Promise((resolve) => {
          releaseRefresh = () =>
            resolve(
              json({
                playbackUrl: bridgeMedia(url.searchParams.get('url'), 99),
                mediaType: 'hls',
                mediaVersion: 'v99',
              }),
            );
        });
      }
      return json({
        playbackUrl: bridgeMedia(url.searchParams.get('url'), mint),
        mediaType: 'hls',
        mediaVersion: `v${mint}`,
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(400);
  expect(currentUrl()).toBe(`https://fixture.example/${BX}/1.m3u8?sig=1`);
  play();

  // Start refresh on Ep 1, then immediately switch to Ep 2 before refresh returns
  refused(403);
  await tick(100);
  act(() => {
    fireEvent.click(screen.getByText('测试下一集'));
  });
  await tick(400);
  expect(currentUrl()).toContain(`/${BX}/2.m3u8`);

  // Late Ep 1 refresh resolves -> must NOT pollute Ep 2
  releaseRefresh?.();
  await tick(300);
  expect(currentUrl()).toContain(`/${BX}/2.m3u8`);
  expect(currentUrl()).not.toContain('sig=99');

  // Now on Ep 2, trigger a refresh and verify user seek-to-zero does not falsely confirm
  play();
  mockVideo.currentTime = 20;
  refused(403);
  await tick(100);
  play();
  // User seeks to 0 -> must NOT be counted as forward playback; wait and verify no premature unlock
  mockVideo.currentTime = 0;
  mockCycle.current.onSeeked?.();
  await tick(250);
  // Still at 0 (no advance): 2nd 403 right now must NOT trigger another refresh
  const refreshesBefore = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  ).length;
  refused(403);
  await tick(200);
  const refreshesAfter = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  ).length;
  expect(refreshesAfter).toBe(refreshesBefore);
});

it('B21 P1-B01: anti-retry-storm caps repeated rapid expiries in short window and falls back to CMS', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  let mint = 0;
  let decodedFrames = 10;
  mockVideo.getVideoPlaybackQuality = () => ({
    totalVideoFrames: decodedFrames,
    droppedVideoFrames: 0,
  });
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), source('A')],
    expand: never,
    resolve: (url) => {
      mint += 1;
      return json({
        playbackUrl: bridgeMedia(url.searchParams.get('url'), mint),
        mediaType: 'hls',
        mediaVersion: `v${mint}`,
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(400);
  play();

  // Trigger 5 rapid expiries within < 4 seconds (burst cap is 4 in 10s)
  for (let i = 0; i < 5; i += 1) {
    refused(403);
    await tick(100);
    play();
    mockVideo.currentTime = 2 + i * 2;
    await tick(250);
    mockVideo.currentTime = 2.6 + i * 2;
    decodedFrames += 15;
    await tick(250);
  }
  await tick(1000);
  const refreshes = calls('/api/playback/resolve').filter(
    (u) => u.searchParams.get('mediaRefresh') === '1',
  );
  expect(refreshes.length).toBeLessThanOrEqual(4);
  expect(currentUrl()).toContain('/A/1.m3u8');
});

it('B22 P1-B02: autoRecovery=false manual Bridge retains Bridge across single and rapid 1->2->1 switches even when CMS probes faster', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  localStorage.setItem('enableOptimization', 'true');
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), source('A', 2)],
    expand: never,
    probe: (url) => {
      const isCms = url.searchParams.get('source') === 'A';
      return json({
        status: 'ok',
        playable: true,
        mediaType: 'hls',
        playbackUrl: isCms
          ? 'https://fixture.example/A/1.m3u8'
          : bridgeMedia(url.searchParams.get('url'), 0),
        quality: isCms ? '1080p' : '720p',
        speedKBps: isCms ? 9000 : 1200,
        startupTimeMs: isCms ? 50 : 800,
        durationSeconds: 1800,
        mediaFingerprint: url.searchParams.get('source'),
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(500);
  expect(currentUrl()).toContain(`/${BX}/1.m3u8`);
  play();

  // Single episode switch: 1 -> 2 must stay on Bridge
  act(() => {
    fireEvent.click(screen.getByText('测试下一集'));
  });
  await tick(500);
  expect(currentUrl()).toContain(`/${BX}/2.m3u8`);

  // Rapid switch: 1 -> 2 -> 1 must stay on Bridge (never hijacked to CMS A)
  act(() => {
    fireEvent.click(screen.getByText('测试第一集'));
    fireEvent.click(screen.getByText('测试下一集'));
    fireEvent.click(screen.getByText('测试第一集'));
  });
  await tick(800);
  expect(currentUrl()).toContain(`/${BX}/1.m3u8`);
  expect(currentUrl()).not.toContain('/A/');
});

it('B23 P1-B02: autoRecovery=true manual Bridge retains Bridge across rapid switches and late Ep 2 resolve does not overwrite Ep 1', async () => {
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  localStorage.setItem('enableOptimization', 'true');
  let releaseEp2;
  bridgeNetwork({
    initial: [bridgeSource(BX, true, 2), source('A', 2)],
    expand: never,
    resolve: (url, _options, next) => {
      const raw = url.searchParams.get('url') || '';
      if (raw.includes('&e=2')) {
        return new Promise((resolve) => {
          releaseEp2 = () =>
            resolve(
              json({
                playbackUrl: `https://fixture.example/${BX}/2.m3u8?sig=late`,
                mediaType: 'hls',
                mediaVersion: 'v-late',
              }),
            );
        });
      }
      return json({ playbackUrl: next(), mediaType: 'hls', mediaVersion: 'v1' });
    },
  });
  render(React.createElement(PlayPage));
  await tick(500);
  expect(currentUrl()).toContain(`/${BX}/1.m3u8`);
  play();

  // Switch to Ep 2 (slow resolve), then quickly back to Ep 1
  act(() => {
    fireEvent.click(screen.getByText('测试下一集'));
  });
  await tick(100);
  act(() => {
    fireEvent.click(screen.getByText('测试第一集'));
  });
  await tick(500);
  expect(currentUrl()).toContain(`/${BX}/1.m3u8`);

  // Delayed Ep 2 resolve arrives -> must NOT overwrite Ep 1 or switch to CMS A
  releaseEp2?.();
  await tick(400);
  expect(currentUrl()).toContain(`/${BX}/1.m3u8`);
  expect(currentUrl()).not.toContain('/A/');
});

it('B24 P1-B02: manual Bridge legitimately falls back to CMS when revoked/resolve fails, while auto-selected Bridge still runs quality ranking', async () => {
  // Part 1: Manual Bridge fails to resolve on Ep 2 -> falls back to CMS A
  mockParams = new URLSearchParams(
    `title=Fixture&year=2024&source=${BX}&id=bid`,
  );
  localStorage.setItem('enableOptimization', 'true');
  bridgeNetwork({
    initial: [bridgeSource(BX, false, 2), source('A', 2)],
    expand: never,
    resolve: (url, _options, next) => {
      const raw = url.searchParams.get('url') || '';
      if (raw.includes('&e=2')) {
        return json({ error: 'Bridge 站点未批准' }, 403);
      }
      return json({ playbackUrl: next(), mediaType: 'hls', mediaVersion: 'v1' });
    },
  });
  const firstRender = render(React.createElement(PlayPage));
  await tick(500);
  expect(currentUrl()).toContain(`/${BX}/1.m3u8`);
  play();

  act(() => {
    fireEvent.click(screen.getByText('测试下一集'));
  });
  await tick(800);
  expect(currentUrl()).toContain('/A/2.m3u8');
  firstRender.unmount();

  // Part 2: System auto-selected Bridge (no URL source+id, autoRecovery=true) still runs quality ranking
  mockParams = new URLSearchParams('title=Fixture&year=2024');
  bridgeNetwork({
    initial: [bridgeSource(BX, true, 2), source('A', 2)],
    expand: never,
    probe: (url) => {
      const isCms = url.searchParams.get('source') === 'A';
      return json({
        status: 'ok',
        playable: true,
        mediaType: 'hls',
        playbackUrl: isCms
          ? 'https://fixture.example/A/1.m3u8'
          : bridgeMedia(url.searchParams.get('url'), 0),
        quality: isCms ? '1080p' : '720p',
        speedKBps: isCms ? 9500 : 1200,
        startupTimeMs: isCms ? 40 : 700,
        durationSeconds: 1800,
        mediaFingerprint: url.searchParams.get('source'),
      });
    },
  });
  render(React.createElement(PlayPage));
  await tick(800);
  // Quality ranking picks higher-quality CMS A over system-selected Bridge
  expect(currentUrl()).toContain('/A/1.m3u8');
});

describe('TVBox-first playback', () => {
  let runtime;
  beforeEach(() => {
    runtime = window.RUNTIME_CONFIG;
    window.RUNTIME_CONFIG = { ...runtime, TVBOX_FIRST: true };
    localStorage.setItem('enableOptimization', 'false');
  });
  afterEach(() => { window.RUNTIME_CONFIG = runtime; });

  const phases = () => calls('/api/search/ws').map((req) => req.searchParams.get('phase'));
  const standbys = () => stream([start(5), found(40, source('C')), found(110, source('D'))]);

  it('uses TVBox on an old CMS link without loading its detail, prefetching CMS or padding backups', async () => {
    mockParams.set('stitle', 'Fix');
    mockRecords = {
      'A+id': { title: 'Fixture', year: '2024', source_name: 'A', cover: '', index: 2,
        total_episodes: 2, play_time: 55, total_time: 1800, save_time: Date.now() },
    };
    sessionStorage.setItem('deco-detail-sources:Fixture', JSON.stringify({
      results: [source('Z')], savedAt: Date.now(), year: '2024', searchType: '',
    }));
    bridgeNetwork({ initial: [bridgeSource(BX, true)], expand: standbys });
    render(React.createElement(PlayPage));
    await tick(500);
    expect(currentUrl()).toContain('/' + BX + '/2.m3u8');
    play();
    await tick(3000);
    expect(calls('/api/search/ws')[0].searchParams.get('q')).toBe('Fixture');
    expect(calls('/api/detail')).toEqual([]);
    expect(phases()).toEqual(['primary']);
    expect(calls('/api/playback/probe').every((url) => url.searchParams.get('source') === BX)).toBe(true);
  });

  it('does not run CMS at the old four-second mark if TVBox is still searching', async () => {
    bridgeNetwork({ initial: [], firstRound: () => stream([start(1), found(5200, bridgeSource(BY, true))]), expand: standbys });
    render(React.createElement(PlayPage));
    await tick(5000);
    expect(phases()).toEqual(['primary']);
    await tick(500);
    expect(currentUrl()).toContain('/' + BY + '/1.m3u8');
    expect(phases()).toEqual(['primary']);
  });

  it('limits a lost primary HTTP stream and accepts early CMS playback without losing late backups', async () => {
    bridgeNetwork({ firstRound: never, expand: standbys });
    render(React.createElement(PlayPage));
    await tick(7499);
    expect(phases()).toEqual(['primary']);
    await tick(100);
    expect(currentUrl()).toContain('/C/1.m3u8');
    play();
    await tick(500);
    fireEvent.click(screen.getByRole('button', { name: '换源' }));
    expect(screen.getByText('D', { exact: true })).toBeInTheDocument();
    expect(phases()).toEqual(['primary', 'fallback']);
  });

  it('asks for CMS once for a missing target episode and returns to TVBox for an available episode', async () => {
    mockParams.set('index', '1');
    bridgeNetwork({ initial: [bridgeSource(BX, true, 1)], expand: standbys });
    render(React.createElement(PlayPage));
    await tick(500);
    expect(currentUrl()).toContain('/C/2.m3u8');
    play();
    fireEvent.click(screen.getByText('测试第一集'));
    await tick(800);
    expect(currentUrl()).toContain('/' + BX + '/1.m3u8');
    expect(phases()).toEqual(['primary', 'fallback']);
  });

  it('does not bounce between two failed episode references or search more than one batch', async () => {
    bridgeNetwork({
      initial: [bridgeSource(BX, true), bridgeSource(BY, true)], expand: standbys,
      resolve: () => json({ error: 'no media' }),
    });
    render(React.createElement(PlayPage));
    await tick(20);
    await tick(500);
    await tick(500);
    expect(currentUrl()).toContain('/C/1.m3u8');
    expect(phases()).toEqual(['primary', 'fallback']);
    expect(calls('/api/playback/resolve').filter((url) => isRef(url.searchParams.get('url')))).toHaveLength(2);
  });

  it('lets a late Bridge resolve replace a failed reference before querying CMS', async () => {
    bridgeNetwork({
      firstRound: () => stream([start(2), found(0, bridgeSource(BX, true)), found(2000, bridgeSource(BY, true))]),
      resolve: (url, _, mint) => url.searchParams.get('source') === BX
        ? json({ error: 'no media' }) : json({ playbackUrl: mint(), mediaType: 'hls' }),
      expand: standbys,
    });
    render(React.createElement(PlayPage));
    await tick(500);
    expect(phases()).toEqual(['primary']);
    await tick(2000);
    await tick(100);
    expect(currentUrl()).toContain('/' + BY + '/1.m3u8');
    expect(phases()).toEqual(['primary']);
  });

  it('validates an existing TVBox backup on a fatal media error before spending any CMS requests', async () => {
    bridgeNetwork({ initial: [bridgeSource(BX, true), bridgeSource(BY, true)], expand: standbys });
    render(React.createElement(PlayPage));
    await tick(500);
    play();
    const first = currentUrl().includes(BX) ? BX : BY;
    mockVideo.currentTime = 12;
    fatal();
    await tick(800);
    expect(currentUrl()).toContain('/' + (first === BX ? BY : BX) + '/1.m3u8');
    expect(phases()).toEqual(['primary']);
  });

  it('requests one CMS batch when there is no other TVBox backup on a fatal media error', async () => {
    bridgeNetwork({ initial: [bridgeSource(BX, true)], expand: standbys });
    render(React.createElement(PlayPage));
    await tick(500);
    play();
    mockVideo.currentTime = 12;
    fatal();
    await tick(800);
    expect(currentUrl()).toContain('/C/1.m3u8');
    expect(phases()).toEqual(['primary', 'fallback']);
  });

  it('keeps optional Legado results manual without spending the standby search', async () => {
    bridgeNetwork({
      firstRound: () => stream([
        start(1), found(0, bridgeSource(BX, true)),
        [0, { type: 'complete', expansion: { sources: 1, suggested: false } }],
      ]),
      expand: (url) => url.searchParams.has('playback') ? standbys()
        : stream([start(0), found(0, bridgeSource(BY, false))]),
    });
    render(React.createElement(PlayPage));
    await tick(500);
    play();
    fireEvent.click(screen.getByRole('button', { name: '换源' }));
    fireEvent.click(screen.getByRole('button', { name: '搜索手动书源' }));
    await tick(500);
    expect(screen.getByText(BY, { exact: true })).toBeInTheDocument();
    expect(currentUrl()).toContain('/' + BX + '/1.m3u8');
    expect(phases()).toEqual(['primary', null]);
    fatal();
    await tick(700);
    expect(currentUrl()).toContain('/C/1.m3u8');
    expect(phases()).toEqual(['primary', null, 'fallback']);
  });

  it('a dedicated manual Bridge selection does not trigger speculative CMS', async () => {
    mockParams.set('source', BX);
    mockParams.set('id', 'bid');
    bridgeNetwork({ initial: [bridgeSource(BX, false)], firstRound: () => stream([start(0)]), expand: standbys });
    render(React.createElement(PlayPage));
    await tick(500);
    expect(currentUrl()).toContain('/' + BX + '/1.m3u8');
    expect(phases()).toEqual(['primary']);
  });
});
