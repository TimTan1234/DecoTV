/** @jest-environment node */
jest.mock('../src/lib/config', () => ({
  getConfig: jest.fn(),
  toApiSite: jest.fn((source) => source),
}));
jest.mock('../src/lib/admin-config-mutation', () => ({
  persistAdminConfigMutation: jest.fn(),
}));
jest.mock('../src/lib/downstream', () => ({
  searchFromApi: jest.fn(),
  getDetailFromApi: jest.fn(),
}));
jest.mock('../src/lib/playback-url-resolver', () => ({
  resolveExternalPlaybackUrl: jest.fn(),
}));
jest.mock('../src/lib/public-http', () => ({
  ...jest.requireActual('../src/lib/public-http'),
  fetchPublicHttp: jest.fn(),
}));
const { NextRequest } = require('next/server');
const { createHmac } = require('node:crypto');
const { getConfig } = require('../src/lib/config');
const {
  persistAdminConfigMutation,
} = require('../src/lib/admin-config-mutation');
const { searchFromApi, getDetailFromApi } = require('../src/lib/downstream');
const {
  resolveExternalPlaybackUrl,
} = require('../src/lib/playback-url-resolver');
const { fetchPublicHttp } = require('../src/lib/public-http');
const { handleTrial, handleTrialMedia } = require('../src/lib/tvbox/trial');
const { endpointId } = require('../src/lib/source-pool-model');
const { recordPlaybackEvidence } = require('../src/lib/source-heartbeat');
const {
  isUsableCandidate,
  promoteCandidate,
} = require('../src/lib/source-pool');
const password = 'tvbox-fixture-secret';
const api = 'https://fixture.example/api';
const vod = 'https://fixture.example/fixture.m3u8';
const identity = endpointId(api, true);
const base = 1_800_000_000_000;
let db;
let env;
let clock;

beforeEach(() => {
  env = { ...process.env };
  Object.assign(process.env, {
    PASSWORD: password,
    USERNAME: 'owner',
    NEXT_PUBLIC_STORAGE_TYPE: 'redis',
  });
  clock = jest.spyOn(Date, 'now').mockReturnValue(base);
  jest.clearAllMocks();
  globalThis.decotvTrials.clear();
  const site = { key: 'site', name: 'Example', api };
  db = {
    SourceConfig: [],
    SourcePool: [
      {
        ...site,
        key: 'candidate',
        from: 'custom',
        endpointId: identity,
        endpointRevision: 1,
        tvboxManaged: true,
        tvboxBinding: true,
        sources: [
          {
            subscriptionId: 'subscription',
            revision: 1,
            upstreamKey: site.key,
            name: site.name,
            api,
          },
        ],
      },
    ],
    SourcePoolConfig: {
      subscriptions: [
        {
          subscriptionId: 'subscription',
          url: 'https://fixture.example/sub',
          format: 'tvbox',
          enabled: true,
          revision: 1,
          lastListing: [site],
        },
      ],
    },
  };
  getConfig.mockImplementation(async () => structuredClone(db));
  persistAdminConfigMutation.mockImplementation(async (candidate) => {
    db = structuredClone(candidate);
  });
  searchFromApi.mockResolvedValue([{ id: 'fixture-movie', title: 'Fixture' }]);
  getDetailFromApi.mockResolvedValue({
    episodes: [vod],
    episodes_titles: ['Episode'],
  });
  resolveExternalPlaybackUrl.mockResolvedValue({
    resolvedUrl: vod,
    mediaType: 'hls',
  });
  fetchPublicHttp.mockImplementation(async (url) =>
    url.endsWith('.m3u8')
      ? new Response('#EXTM3U\n#EXTINF:6,\nclip.ts\n#EXT-X-ENDLIST\n')
      : new Response('test bytes', {
          headers: { 'Content-Type': 'video/mp2t' },
        }),
  );
});
afterEach(() => {
  clock.mockRestore();
  process.env = env;
});

function login(request, user = 'owner') {
  if (user)
    request.cookies.set(
      'auth',
      encodeURIComponent(
        JSON.stringify({
          username: user,
          signature: createHmac('sha256', password).update(user).digest('hex'),
        }),
      ),
    );
  return request;
}
async function send(action, payload = {}, user) {
  const request = login(
    new NextRequest('https://app.example/api/admin/tvbox/trial', {
      method: 'POST',
      body: JSON.stringify({ action, ...payload }),
    }),
    user,
  );
  const response = await handleTrial(request);
  return { status: response.status, data: await response.json() };
}
async function getAsset(path, user) {
  const response = await handleTrialMedia(
    login(new NextRequest(new URL(path, 'https://app.example')), user),
  );
  return {
    status: response.status,
    text: await response.text(),
    headers: response.headers,
  };
}
async function start() {
  const search = await send('search', { key: 'candidate', query: 'Fixture' });
  expect(search.status).toBe(200);
  const { id, videos } = search.data;
  expect((await send('detail', { id, video: 'forged-video' })).status).toBe(
    400,
  );
  expect(
    (await send('detail', { id, video: videos[0].key })).data.episodes,
  ).toEqual(['Episode']);
  const reply = await send('start', {
    id,
    episode: 0,
    url: 'http://127.0.0.1/',
  });
  expect(resolveExternalPlaybackUrl).toHaveBeenCalledWith(
    vod,
    expect.anything(),
  );
  expect(reply.status).toBe(200);
  const manifest = await getAsset(reply.data.media);
  expect(manifest.headers.get('cache-control')).toBe('private, no-store');
  expect(manifest.text).not.toContain('fixture.example');
  expect((await getAsset(manifest.text.split('\n')[2], 'other')).status).toBe(
    403,
  );
  expect((await getAsset(manifest.text.split('\n')[2])).status).toBe(200);
  return id;
}

test('trial requires a cloud owner and an active approved candidate', async () => {
  expect(
    (await send('search', { key: 'candidate', query: 'test' }, null)).status,
  ).toBe(403);
  expect(
    (await send('search', { key: 'candidate', query: 'test' }, 'other')).status,
  ).toBe(403);
  expect((await send('search', { key: 'unknown', query: 'test' })).status).toBe(
    403,
  );
  db.SourcePoolConfig.subscriptions[0].enabled = false;
  expect(
    (await send('search', { key: 'candidate', query: 'test' })).status,
  ).toBe(403);
  expect(searchFromApi).not.toHaveBeenCalled();
});

async function observations(id) {
  for (const i of [0, 1, 2, 3]) {
    clock.mockReturnValue(base + i * 1900);
    expect(
      (
        await send('observe', {
          id,
          sample: { time: i * 1.9 + 0.1, frames: 2 + i * 40 },
        })
      ).status,
    ).toBe(200);
  }
}

test('time-spaced frame observations authorize one evidence write and normal promotion after health', async () => {
  const id = await start();
  expect((await send('commit', { id, success: true })).status).toBe(422);
  await observations(id);
  expect((await send('commit', { id })).status).toBe(200);
  expect((await send('commit', { id })).status).toBe(200);
  expect(persistAdminConfigMutation).toHaveBeenCalledTimes(1);
  expect(db.SourceConfig).toEqual([]);
  const candidate = db.SourcePool[0];
  expect(candidate.tvboxPlaybackEvidence).toMatchObject({
    endpointId: identity,
    endpointRevision: 1,
    transactionId: id,
    videoId: 'fixture-movie',
    episode: 0,
    observedMs: 5700,
    decodedFrames: 120,
  });
  expect(isUsableCandidate(candidate)).toBe(false);
  Object.assign(candidate, {
    lastHeartbeatStatus: 'valid',
    consecutiveValid: 2,
  });
  expect(promoteCandidate(db, 'candidate')).toEqual({ ok: true });
  expect(db.SourceConfig[0].tvboxPlaybackEvidence.transactionId).toBe(id);
});

test.each([
  ['stationary media', { time: 0.1, frames: 20 }],
  ['frozen video frames', { time: 2, frames: 2 }],
  ['seek jump', { time: 15, frames: 20 }],
])('rejects observations from %s', async (_, second) => {
  const id = await start();
  expect(
    (await send('observe', { id, sample: { time: 0.1, frames: 2 } })).status,
  ).toBe(200);
  clock.mockReturnValue(base + 1900);
  expect((await send('observe', { id, sample: second })).status).toBe(422);
  expect((await send('commit', { id })).status).toBe(422);
  expect(persistAdminConfigMutation).not.toHaveBeenCalled();
});

test.each(['expired', 'edited', 'deleted', 'disabled', 'owner revision'])(
  'rejects a late result when candidate is %s',
  async (reason) => {
    const id = await start();
    await observations(id);
    if (reason === 'expired') clock.mockReturnValue(base + 31_000);
    if (reason === 'edited') db.SourcePool[0].endpointRevision += 1;
    if (reason === 'deleted') db.SourcePool = [];
    if (reason === 'disabled') db.SourcePool[0].disabled = true;
    if (reason === 'owner revision') {
      db.SourcePoolConfig.subscriptions[0].revision = 2;
      db.SourcePool[0].sources[0].revision = 2;
    }
    expect((await send('commit', { id })).status).toBe(410);
    expect(persistAdminConfigMutation).not.toHaveBeenCalled();
  },
);

test('health renews only a current admission chain and cannot manufacture expired browser evidence', async () => {
  const id = await start();
  await observations(id);
  expect((await send('commit', { id })).status).toBe(200);
  const candidate = db.SourcePool[0];
  const timestamp = (hour) => new Date(base + hour * 3_600_000).toISOString();
  const probe = { valid: true, playbackStatus: 'passed' };
  recordPlaybackEvidence(candidate, probe, timestamp(5));
  recordPlaybackEvidence(candidate, probe, timestamp(10));
  expect(candidate.lastPlaybackAt).toBe(timestamp(10));
  expect(candidate.tvboxPlaybackEvidence.verifiedAt).toBe(
    new Date(base + 5700).toISOString(),
  );
  recordPlaybackEvidence(candidate, probe, timestamp(17));
  expect(candidate.playbackStatus).toBe('unverified');
  expect(candidate.lastPlaybackAt).toBe(timestamp(10));
});
