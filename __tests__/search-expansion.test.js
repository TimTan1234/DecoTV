/**
 * @jest-environment node
 */
/* global beforeEach, describe, expect, it, jest */

const mockDb = {
  getAdminConfig: jest.fn(),
  saveAdminConfig: jest.fn(),
};

jest.mock('@/lib/db', () => ({ db: mockDb }));

const { invalidateConfigCache } = require('../src/lib/config');
const {
  findApiSite,
  getExpansionSources,
  getPlaybackExpansionSources,
  hasTitleMatch,
  normalizeTitleForMatch,
  selectExpansionSources,
} = require('../src/lib/search-expansion');

const candidate = (key, speed, extra = {}) => ({
  key,
  name: `C ${key}`,
  api: `https://cand-${key}.example.com/api.php/provide/vod`,
  from: 'custom',
  disabled: false,
  origin: 'sub',
  lastHeartbeatStatus: 'valid',
  playbackStatus: 'passed',
  lastPlaybackAt: new Date().toISOString(),
  lastHeartbeatSpeedMbps: speed,
  lastHeartbeatLatencyMs: 100,
  consecutiveValid: 3,
  ...extra,
});

const first = (key) => ({
  key,
  name: key,
  api: `https://formal-${key}.example.com/api.php/provide/vod`,
});

describe('hasTitleMatch', () => {
  const r = (title) => ({ title });

  it('matches partial titles', () => {
    expect(hasTitleMatch([r('流浪地球2')], '流浪地球')).toBe(true);
    expect(hasTitleMatch([r('流浪')], '流浪地球')).toBe(false);
  });

  it('ignores spaces, punctuation and case', () => {
    expect(
      hasTitleMatch([r('Spider-Man: 英雄 无归')], 'spiderman 英雄无归'),
    ).toBe(true);
    expect(hasTitleMatch([r('哈利·波特')], '哈利 波特')).toBe(true);
  });

  it('compares traditional and simplified as equal', () => {
    expect(hasTitleMatch([r('復仇者聯盟')], '复仇者联盟')).toBe(true);
    expect(hasTitleMatch([r('复仇者联盟')], '復仇者聯盟')).toBe(true);
  });

  it('returns false for no results or no match', () => {
    expect(hasTitleMatch([], '三体')).toBe(false);
    expect(hasTitleMatch([r('三国演义')], '三体')).toBe(false);
  });

  it('treats an empty normalized query as matched', () => {
    expect(normalizeTitleForMatch(' ！？ ')).toBe('');
    expect(hasTitleMatch([], ' ！？ ')).toBe(true);
  });
});

describe('selectExpansionSources', () => {
  it('skips unusable, adult and private candidates', () => {
    const pool = [
      candidate('ok', 5),
      candidate('invalid', 9, { lastHeartbeatStatus: 'invalid' }),
      candidate('fresh', 9, { consecutiveValid: 1 }),
      candidate('adult-flag', 9, { is_adult: true }),
      candidate('adult-name', 9, { name: '🔞 something' }),
      candidate('private', 9, {
        api: 'http://192.168.1.5/api.php/provide/vod',
      }),
    ];
    expect(selectExpansionSources(pool, []).map((s) => s.key)).toEqual(['ok']);
  });

  it('dedupes against first round by key and normalized api', () => {
    const pool = [
      candidate('same-key', 9),
      candidate('same-api', 8, {
        api: 'http://FORMAL-a.example.com/api.php/provide/vod/',
      }),
      candidate('fresh', 1),
    ];
    const firstRound = [first('a'), { ...first('b'), key: 'same-key' }];
    expect(selectExpansionSources(pool, firstRound).map((s) => s.key)).toEqual([
      'fresh',
    ]);
  });

  it('ranks by quality and caps at limit minus first round count', () => {
    const pool = [
      candidate('slow', 1),
      candidate('fast', 9),
      candidate('mid', 5),
    ];
    const firstRound = [first('a'), first('b'), first('c')];
    expect(
      selectExpansionSources(pool, firstRound, 5).map((s) => s.key),
    ).toEqual(['fast', 'mid']);
    expect(selectExpansionSources(pool, firstRound, 3)).toEqual([]);
  });
});

function storedConfig(overrides = {}) {
  return {
    ConfigFile: '',
    ConfigSubscribtion: { URL: '', AutoUpdate: false, LastCheck: '' },
    SiteConfig: {
      SiteName: 'DecoTV',
      Announcement: '',
      SearchDownstreamMaxPage: 5,
      SiteInterfaceCacheTime: 7200,
      DoubanProxyType: 'auto',
      DoubanProxy: '',
      DoubanImageProxyType: 'auto',
      DoubanImageProxy: '',
      TmdbProxyType: 'direct',
      TmdbProxy: '',
      TmdbReverseProxy: '',
      DisableYellowFilter: false,
      FluidSearch: true,
      SearchResultLoadMode: 'infinite',
    },
    UserConfig: {
      Users: [
        { username: 'owner', role: 'owner', banned: false },
        { username: 'free', role: 'user', banned: false },
        {
          username: 'limited',
          role: 'user',
          banned: false,
          enabledApis: ['f1'],
        },
        { username: 'tagged', role: 'user', banned: false, tags: ['t'] },
      ],
      Tags: [{ name: 't', enabledApis: ['f1'] }],
    },
    SourceConfig: [
      {
        key: 'f1',
        name: 'F1',
        api: 'https://f1.example.com/api.php/provide/vod',
        from: 'custom',
        disabled: false,
      },
      {
        key: 'f-off',
        name: 'Off',
        api: 'https://off.example.com/api.php/provide/vod',
        from: 'custom',
        disabled: true,
      },
    ],
    SourcePool: [
      candidate('good', 5),
      candidate('bad', 5, { lastHeartbeatStatus: 'invalid' }),
      candidate('adult', 5, { is_adult: true }),
    ],
    CustomCategories: [],
    LiveConfig: [],
    ...overrides,
  };
}

describe('findApiSite / getExpansionSources', () => {
  beforeEach(() => {
    invalidateConfigCache();
    mockDb.getAdminConfig.mockReset();
    mockDb.saveAdminConfig.mockReset();
    process.env.USERNAME = 'owner';
    let stored = storedConfig();
    mockDb.getAdminConfig.mockImplementation(async () => stored);
    mockDb.saveAdminConfig.mockImplementation(async (config) => {
      stored = config;
    });
  });

  it('continues with remaining formal sites before eligible candidates and respects restrictions', async () => {
    const formal = [first('a'), first('b')];
    expect(
      (await getPlaybackExpansionSources('free', formal, [formal[0]])).map(
        (s) => s.key,
      ),
    ).toEqual(['b', 'good']);
    expect(
      (
        await getPlaybackExpansionSources('limited', [formal[0]], [formal[0]])
      ).map((s) => s.key),
    ).toEqual([]);
  });

  it('finds a formal source first', async () => {
    expect((await findApiSite('f1', 'free'))?.key).toBe('f1');
  });

  it('falls back to a usable candidate', async () => {
    expect((await findApiSite('good', 'free'))?.key).toBe('good');
    expect((await findApiSite('good'))?.key).toBe('good');
  });

  it('does not find unusable or adult candidates, disabled formal, or unknown keys', async () => {
    expect(await findApiSite('bad', 'free')).toBeUndefined();
    expect(await findApiSite('adult', 'free')).toBeUndefined();
    expect(await findApiSite('nope', 'free')).toBeUndefined();
  });

  it('hides candidates from users restricted by enabledApis or tags', async () => {
    expect((await findApiSite('f1', 'limited'))?.key).toBe('f1');
    expect(await findApiSite('good', 'limited')).toBeUndefined();
    expect(await findApiSite('good', 'tagged')).toBeUndefined();
    expect(await getExpansionSources('limited', [])).toEqual([]);
    expect((await getExpansionSources('free', [])).map((s) => s.key)).toEqual([
      'good',
    ]);
  });
});
