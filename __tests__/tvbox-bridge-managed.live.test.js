/** @jest-environment node */
// Live local integration: DecoTV's own server code against a real adapter and
// a real Meow container running a locally built test spider. Skipped unless
// BRIDGE_LIVE_URL, BRIDGE_LIVE_TOKEN and BRIDGE_LIVE_MD5 are set (see
// docs/home-playback-p0-report.md, "本地集成验证"). No third-party plugin.
jest.mock('../src/lib/config', () => ({
  ...jest.requireActual('../src/lib/config'),
  getConfig: jest.fn(),
  getUserEnabledApiKeys: jest.fn(() => null),
}));
jest.mock('../src/lib/admin-config-mutation', () => ({
  persistAdminConfigMutation: jest.fn(),
}));
jest.mock('../src/lib/tvbox/parser', () => ({
  ...jest.requireActual('../src/lib/tvbox/parser'),
  inspectSubscription: jest.fn(),
}));

const { createHmac } = require('node:crypto');
const { NextRequest } = require('next/server');

const live = process.env.BRIDGE_LIVE_URL;
const maybe = live ? describe : describe.skip;

maybe('live Bridge (real adapter + real Meow)', () => {
  const { getConfig } = require('../src/lib/config');
  const {
    persistAdminConfigMutation,
  } = require('../src/lib/admin-config-mutation');
  const { inspectSubscription } = require('../src/lib/tvbox/parser');
  const {
    handleTvbox,
    handleBridgeConnect,
  } = require('../src/lib/tvbox/admin');
  const { managedApplySettled } = require('../src/lib/tvbox/bridge-managed');
  const {
    bridgeApiSites,
    getBridgeDetail,
    searchBridge,
  } = require('../src/lib/tvbox/source-adapters');
  const { resolveBridgeEpisode } = require('../src/lib/tvbox/playback-cache');
  const { fetchBridgeRegistry } = require('../src/lib/tvbox/bridge-client');

  const PASSWORD = 'live-password';
  const OWNER = 'owner';
  const md5 = process.env.BRIDGE_LIVE_MD5;
  let db;
  let session;
  const id = (n) => 'tvb_' + String(n).repeat(64);
  const plugin = (n, key, cspApi, extra = {}) => ({
    id: id(n),
    key,
    name: key,
    type: 3,
    category: 'bridge',
    reason: '',
    stage: 'unverified',
    dependencies: [],
    runtime: 'csp',
    cspApi,
    pluginMd5: md5,
    ...extra,
  });

  beforeAll(() => {
    Object.assign(process.env, {
      PASSWORD,
      USERNAME: OWNER,
      NEXT_PUBLIC_STORAGE_TYPE: 'redis',
      TVBOX_BRIDGE_URL: live,
      TVBOX_BRIDGE_TOKEN: process.env.BRIDGE_LIVE_TOKEN,
      TVBOX_BRIDGE_CONFIG_ID: process.env.BRIDGE_LIVE_CONFIG_ID || 'home',
    });
    db = {
      configRevision: 1,
      SourceConfig: [],
      SourcePool: [],
      SourcePoolConfig: {
        enabled: true,
        subscriptions: [],
        waiting: [],
        targetActive: 20,
        syncIntervalHours: 24,
      },
      UserConfig: { Users: [{ username: OWNER, role: 'owner' }] },
    };
    getConfig.mockImplementation(async () => structuredClone(db));
    persistAdminConfigMutation.mockImplementation(async (next) => {
      db = { ...structuredClone(next), configRevision: db.configRevision + 1 };
      return db;
    });
    inspectSubscription.mockResolvedValue({
      digest: 'live',
      issues: [],
      sites: [
        plugin(2, '阿尔法', 'csp_AlphaGuard', { ext: 'alpha-ext' }),
        plugin(3, '贝塔', 'csp_BetaGuard', {
          ext: { site: 'https://b.example' },
        }),
        plugin(4, '盘', 'csp_AliPanGuard'),
        plugin(5, '同类甲', 'csp_DeltaGuard', { ext: 'one' }),
        plugin(6, '同类乙', 'csp_DeltaGuard', { ext: 'two' }),
      ],
    });
  });

  function request(path, body) {
    const signature = createHmac('sha256', PASSWORD)
      .update(OWNER)
      .digest('hex');
    const req = new NextRequest(`http://localhost:3000${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { Origin: 'http://localhost:3000' },
    });
    req.cookies.set(
      'auth',
      encodeURIComponent(JSON.stringify({ username: OWNER, signature })),
    );
    if (session) req.cookies.set('decotv-tvbox-session', session);
    return req;
  }

  test('preview -> one confirmation -> real apply -> search, detail, play resolve', async () => {
    const previewResponse = await handleTvbox(
      request('/api/admin/tvbox/preview', {
        name: '本地样本',
        url: 'https://config.example/tv',
        enabled: true,
      }),
      'preview',
    );
    session = previewResponse.cookies.get('decotv-tvbox-session')?.value;
    const { preview } = await previewResponse.json();
    const verdicts = Object.fromEntries(
      preview.sites.map((row) => [row.name, row.bridge?.status]),
    );
    expect(verdicts).toEqual({
      阿尔法: 'compatible',
      贝塔: 'compatible',
      盘: 'skipped',
      同类甲: 'skipped',
      同类乙: 'skipped',
    });
    await handleTvbox(
      request('/api/admin/tvbox/commit', {
        previewId: preview.id,
        selectedIds: [],
      }),
      'commit',
    );
    const accepted = await handleBridgeConnect(
      request('/api/admin/tvbox/bridge/connect', {
        previewId: preview.id,
        selectedIds: [id(2), id(3)],
        adminVersion: db.TvboxBridgeConfig?.updatedAt ?? '',
      }),
    );
    expect(accepted.status).toBe(202);
    await managedApplySettled();
    expect(db.TvboxBridgeConfig.managed.state).toBe('active');
    const registry = await fetchBridgeRegistry();
    const sites = bridgeApiSites(db, registry);
    expect(sites.map((site) => site.bridgeSourceId).sort()).toEqual([
      'AlphaGuard',
      'BetaGuard',
    ]);
    for (const site of sites) {
      const results = await searchBridge(site, '流浪地球', { skipCache: true });
      // Bridge search fans out to detail, so titles come from detail.
      expect(results[0].title).toBe(`${site.bridgeSourceId} detail`);
      const detail = await getBridgeDetail(site, results[0].id, {
        username: OWNER,
      });
      expect(detail.episodes).toHaveLength(2);
      const resolved = await resolveBridgeEpisode(detail.episodes[1], {
        username: OWNER,
        origin: 'http://localhost:3000',
        source: site.key,
      });
      expect(resolved).toMatchObject({ resolved: true });
      expect(resolved.resolvedUrl).toBe(
        `https://media.example.com/${site.bridgeSourceId}/ep2.m3u8`,
      );
    }
  }, 300_000);
});
