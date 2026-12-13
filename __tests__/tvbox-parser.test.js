/** @jest-environment node */
const {
  inspectSubscription,
  TVBOX_LIMITS,
} = require('../src/lib/tvbox/parser');
const { verifyCms } = require('../src/lib/tvbox/cms');

const base = 'https://config.example/root.json';
const site = (overrides = {}) => ({
  key: 'sample',
  name: '合成来源',
  type: 1,
  api: 'https://media.example/api',
  ...overrides,
});
function documents(mapping) {
  return jest.fn(async (url) => {
    const item = mapping[url];
    if (!item) throw new Error('Unexpected fixture request');
    const response = new Response(item.text, { status: item.status || 200 });
    if (item.final)
      Object.defineProperty(response, 'url', { value: item.final });
    return response;
  });
}
function single(text) {
  return inspectSubscription(base, {
    fetcher: documents({ [base]: { text } }),
  });
}

test('reads BOM JSON and UTF-8 JSON5 comments, identifiers, strings and trailing comma', async () => {
  const json = await single('\uFEFF' + JSON.stringify({ sites: [site()] }));
  const json5 = await single(
    `/* comment */ { sites: [{key: 'sample', name: '合成来源', type: +0x1, api: 'https://media.example/api', quickSearch: 1,},],}`,
  );
  expect(json.issues).toEqual([]);
  expect(json.sites[0]).toMatchObject({ category: 'cms', stage: 'unverified' });
  expect(json5.sites[0]).toMatchObject({
    id: json.sites[0].id,
    quickSearch: true,
  });
});

test('resolves nested repository, site API and plugin declaration using final redirect URL', async () => {
  const child = 'https://mirror.example/a/child.json';
  const fetcher = documents({
    [base]: {
      text: '{"urls":[{"url":"child.json"}]}',
      final: 'https://mirror.example/a/root.json',
    },
    [child]: {
      final: 'https://cdn.example/version/cfg/site.json',
      text: JSON.stringify({
        spider: '../common.jar;md5;abc',
        sites: [
          site({ api: '../cms?line=2' }),
          site({
            key: 'script',
            type: 3,
            api: './plugin.js',
            jar: './required.jar',
            ext: { rule: './config.txt' },
          }),
        ],
      }),
    },
  });
  const result = await inspectSubscription(base, { fetcher });
  expect(result.issues).toEqual([]);
  expect(result.sites[0]).toMatchObject({
    api: 'https://cdn.example/version/cms?line=2',
    spider: 'https://cdn.example/version/common.jar;md5;abc',
  });
  expect(result.sites[1]).toMatchObject({
    category: 'bridge',
    jar: 'https://cdn.example/version/cfg/required.jar',
    ext: { rule: './config.txt' },
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test('detects a cycle shared across sibling branches and retains valid branches for diagnostics', async () => {
  const fetcher = documents({
    [base]: { text: '{"urls":["./a","./b","./valid"]}' },
    'https://config.example/a': { text: '{"urls":["./b"]}' },
    'https://config.example/b': { text: '{"urls":["./a"]}' },
    'https://config.example/valid': {
      text: JSON.stringify({ sites: [site()] }),
    },
  });
  const result = await inspectSubscription(base, { fetcher });
  expect(result.issues).toEqual([{ code: 'cycle' }]);
  expect(result.sites).toHaveLength(1);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

test('same-key distinct endpoints and duplicate entries have distinct diagnostic IDs', async () => {
  const entries = [site(), site({ api: 'https://media.example/api/' }), site()];
  const { sites } = await single(JSON.stringify({ sites: entries }));
  expect(new Set(sites.map(({ id }) => id)).size).toBe(3);
  expect(sites.map(({ duplicate }) => duplicate)).toEqual([
    undefined,
    undefined,
    'subscription',
  ]);
});

test.each([
  ['<!DOCTYPE html><title>login</title>', 'html'],
  ['', 'empty'],
  ['{"sites":[]}', 'empty'],
  ['{"api_site":{}}', 'format'],
  ['{"sites":[],"urls":[]}', 'format'],
  ['{"sites":[', 'syntax'],
  ['"encrypted-wrapper"', 'format'],
])('rejects malformed config with diagnostic %s', async (text, code) => {
  expect((await single(text)).issues[0].code).toBe(code);
});

test('applies depth/child/site limits and refuses unsafe repositories without requests', async () => {
  const sites = await single(
    JSON.stringify({
      sites: Array.from({ length: TVBOX_LIMITS.sites + 1 }, () => site()),
    }),
  );
  expect(sites.issues[0].code).toBe('site-limit');
  expect(sites.sites).toHaveLength(TVBOX_LIMITS.sites);
  const mapping = {
    [base]: { text: '{"urls":["http://127.0.0.1/data","sub1"]}' },
  };
  for (let i = 1; i <= 4; i++)
    mapping[`https://config.example/sub${i}`] = {
      text: JSON.stringify({ urls: [`sub${i + 1}`] }),
    };
  const fetcher = documents(mapping);
  const result = await inspectSubscription(base, { fetcher });
  expect(result.issues.map(({ code }) => code)).toEqual([
    'unsafe-child',
    'repository-limit',
  ]);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

test('classifies Types 0 through 4, unknown, non-VOD, adult, no-search and header dependencies', async () => {
  const { sites } = await single(
    JSON.stringify({
      sites: [
        site({ type: 0 }),
        site({ type: 1 }),
        site({ type: 2 }),
        site({ type: 3 }),
        site({ type: 4 }),
        site({ type: 99 }),
        site({ name: '直播' }),
        site({ is_adult: true }),
        site({ searchable: 0 }),
        site({ headers: { Authorization: 'fixture-secret' } }),
        site({ api: 'file:///fixture' }),
        site({ api: 'https://media.example/api?pg=2' }),
      ].map((entry, i) => ({ ...entry, key: `site-${i}` })),
    }),
  );
  expect(sites.map((row) => row.category)).toEqual([
    'adapter',
    'cms',
    'unknown',
    'bridge',
    'adapter',
    'unknown',
    'filtered',
    'filtered',
    'filtered',
    'adapter',
    'filtered',
    'adapter',
  ]);
});

test('protocol verification requires valid search, pagination, matching detail and safe episode', async () => {
  const calls = [];
  const fetcher = jest.fn(async (raw) => {
    const url = new URL(raw);
    calls.push(Object.fromEntries(url.searchParams));
    if (!url.searchParams.has('ids'))
      return Response.json({
        pagecount: 2,
        list: [{ vod_id: 7, vod_name: 'Fixture' }],
      });
    const playlist =
      url.searchParams.get('ac') === 'detail'
        ? 'A$csp_id'
        : '1$https://cdn.example/video.m3u8';
    return Response.json({
      list: [{ vod_id: 7, vod_name: 'Fixture', vod_play_url: playlist }],
    });
  });
  const check = jest.fn(async () => {});
  expect(
    await verifyCms(
      'https://media.example/api?line=2',
      'Fixture',
      AbortSignal.timeout(2000),
      fetcher,
      check,
    ),
  ).toMatchObject({
    stage: 'episodes-verified',
    reason: expect.stringContaining('实际播放未验证'),
  });
  expect(calls).toEqual([
    { line: '2', ac: 'videolist', wd: 'Fixture', pg: '1' },
    { line: '2', ac: 'videolist', wd: 'Fixture', pg: '2' },
    { line: '2', ac: 'detail', ids: '7' },
    { line: '2', ac: 'videolist', ids: '7' },
  ]);
  expect(check).toHaveBeenCalledTimes(1);
});

test('protocol HTTP 200 with no valid list never verifies playback episodes', async () => {
  const fetcher = async () =>
    Response.json({
      list: [{ vod_play_url: '1$https://cdn.example/media.m3u8' }],
    });
  expect(
    await verifyCms(
      'https://media.example',
      'Fixture',
      AbortSignal.timeout(2000),
      fetcher,
    ),
  ).toMatchObject({ stage: 'protocol-failed' });
});

test.each(['bad-format', 'timeout'])(
  'isolates a recoverable %s child while preserving the valid branch',
  async (type) => {
    const { PublicHttpError } = require('../src/lib/public-http');
    const good = new URL('/good', base).href;
    const bad = new URL('/bad', base).href;
    const fetcher = async (url) => {
      if (url === base)
        return Response.json({ urls: [{ url: '/good' }, { url: '/bad' }] });
      if (url === good) return Response.json({ sites: [site()] });
      if (url !== bad) throw Error('Unknown test URL');
      if (type === 'timeout') throw new PublicHttpError('timeout');
      return Response.json({ unknown: true });
    };
    const result = await inspectSubscription(base, { fetcher });
    expect(result.sites).toHaveLength(1);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: type === 'timeout' ? 'timeout' : 'format',
        recoverableChild: true,
      }),
    ]);
  },
);
