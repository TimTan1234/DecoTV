/** @jest-environment node */
/* global jest, beforeEach, afterEach, test, expect, structuredClone */
jest.mock('@/lib/config', () => ({
  ...jest.requireActual('@/lib/config'),
  getConfig: jest.fn(),
  getAvailableApiSites: jest.fn(async () => []),
  getUserEnabledApiKeys: jest.fn(),
}));
jest.mock('@/lib/admin-config-mutation', () => ({
  persistAdminConfigMutation: jest.fn(),
}));
jest.mock('@/lib/source-pool', () => ({
  ...jest.requireActual('@/lib/source-pool'),
  getUserPool: jest.fn(async () => []),
}));

const { createHmac } = require('node:crypto');
const { NextRequest } = require('next/server');
const { POST } = require('@/app/api/admin/legado/route');
const { getConfig, getUserEnabledApiKeys } = require('@/lib/config');
const { persistAdminConfigMutation } = require('@/lib/admin-config-mutation');
const { getBridgeSites, searchBridge } = require('@/lib/tvbox/source-adapters');
const { resolveBridgeEpisode } = require('@/lib/tvbox/playback-cache');
const { legadoSettings } = require('@/lib/tvbox/bridge-client');

const id = '9e86c8f4-501d-4c41-a37d-5d05586116d9';
const url = 'https://shuyuan-api.yiove.com/import/book-source/' + id;
const origin = 'http://localhost';
const username = 'owner';
const env = { ...process.env };
const originalFetch = global.fetch;
let db;

function post(body, user = username) {
  const signature = createHmac('sha256', process.env.PASSWORD)
    .update(user)
    .digest('hex');
  return POST(
    new NextRequest(origin + '/api/admin/legado', {
      method: 'POST',
      headers: {
        cookie:
          'auth=' +
          encodeURIComponent(
            JSON.stringify({
              username: user,
              signature,
              password: process.env.PASSWORD,
            }),
          ),
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  delete process.env.TVBOX_BRIDGE_URL;
  Object.assign(process.env, {
    USERNAME: username,
    PASSWORD: 'test-password',
    NEXT_PUBLIC_STORAGE_TYPE: 'redis',
    REDIS_URL: 'redis://localhost',
    LEGADO_BRIDGE_URL: 'http://legado:8788',
    LEGADO_BRIDGE_TOKEN: 'z'.repeat(32),
  });
  db = {};
  getConfig.mockImplementation(async () => structuredClone(db));
  getUserEnabledApiKeys.mockReturnValue(null);
  persistAdminConfigMutation.mockImplementation(async (next) => {
    db = next;
    return next;
  });
  global.fetch = jest.fn();
});
afterEach(() => {
  process.env = { ...env };
  global.fetch = originalFetch;
});

test('owner only, invalid urls never reach the service', async () => {
  expect((await post({ action: 'import', url }, 'guest')).status).toBe(403);
  expect((await post({ action: 'import', url: url + '?x' })).status).toBe(400);
  expect(global.fetch).not.toHaveBeenCalled();
  process.env.LEGADO_BRIDGE_TOKEN = '';
  expect(legadoSettings()).toBeNull();
});

test('standalone import, permission filtering, manual search, lazy playback and revocation', async () => {
  const media = 'https://media.example.org/movie.m3u8';
  const video = { title: '三体剧版', videoId: '/detail/63397' };
  const responses = {
    import: { id, name: '小宝影院', identity: 'a'.repeat(64) },
    search: { items: [video] },
    detail: {
      video,
      lines: [
        {
          lineId: 'main',
          episodes: [{ episodeId: '/play/1', title: '第01集' }],
        },
      ],
    },
    play: { url: media, type: 'hls' },
  };
  global.fetch.mockImplementation(async (target, opts) => {
    expect(target.startsWith('http://legado:8788/v1/')).toBe(true);
    expect(opts.headers.authorization).toBe(
      'Bearer ' + process.env.LEGADO_BRIDGE_TOKEN,
    );
    expect(opts.redirect).toBe('error');
    return Response.json(responses[target.split('/').pop()]);
  });
  expect((await post({ action: 'import', url })).status).toBe(200);
  expect((await post({ action: 'import', url })).status).toBe(200);
  expect(db.LegadoSources).toHaveLength(1);
  getUserEnabledApiKeys.mockReturnValueOnce(new Set(['other']));
  expect(await getBridgeSites('guest')).toEqual([]);
  // Playback (switch-source) searches list it for manual switching only.
  const playbackSites = await getBridgeSites(username, { playback: true });
  expect(playbackSites.map((item) => item.bridgeProvider)).toEqual(['legado']);
  expect(playbackSites[0].bridgeAuto).toBe(false);
  getUserEnabledApiKeys.mockReturnValueOnce(new Set(['other']));
  expect(await getBridgeSites('guest', { playback: true })).toEqual([]);
  const [site] = await getBridgeSites(username);
  const [result] = await searchBridge(site, '三体', { skipCache: true });
  expect(result.bridge_auto).toBe(false);
  expect(global.fetch).toHaveBeenCalledTimes(4);
  const ref = result.episodes[0];
  expect(ref).toMatch(/^\/api\/tvbox\/episode/);
  expect(
    (await resolveBridgeEpisode(ref, { username, origin })).resolvedUrl,
  ).toBe(media);
  expect((await post({ action: 'remove', id })).status).toBe(200);
  expect(
    (await resolveBridgeEpisode(ref, { username, origin })).bridgeCode,
  ).toBe('not-approved');
});

// Dedicated test instance only. This imports the reviewed rule into its data directory.
if (process.env.LEGADO_TEST_URL && process.env.LEGADO_TEST_TOKEN) {
  test.each([
    ['小宝影院', id, '三体剧版', 30],
    ['PPnix', 'ff3cee11-9599-4797-9e2f-dc78eab67bc1', '三体', 30],
    ['77大片网', 'f9c5904c-c04a-4def-a9db-d44f598e831e', '三体', 40],
  ])(
    'real JVM %s through admin, search, detail and signed playback',
    async (name, sourceId, title, count) => {
      process.env.LEGADO_BRIDGE_URL = process.env.LEGADO_TEST_URL;
      process.env.LEGADO_BRIDGE_TOKEN = process.env.LEGADO_TEST_TOKEN;
      global.fetch = originalFetch;
      const response = await post({
        action: 'import',
        url: url.replace(id, sourceId),
      });
      if (!response.ok) throw new Error(JSON.stringify(await response.json()));
      const [site] = await getBridgeSites(username);
      const results = await searchBridge(site, '三体', { skipCache: true });
      expect(site.name).toBe(name);
      const show = results.find(
        (item) => item.title === title && item.episodes.length === count,
      );
      expect(show?.episodes).toHaveLength(count);
      if (name === '77大片网')
        expect(show.episodes_titles.slice(0, 2)).toEqual(['第1集', '第2集']);
      const played = await resolveBridgeEpisode(show.episodes[0], {
        username,
        origin,
      });
      expect(played.mediaType).toBe('hls');
    },
    30000,
  );
}
