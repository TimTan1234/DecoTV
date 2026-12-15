/** @jest-environment node */
// P0: one-confirmation subscription -> Bridge flow (simulated Bridge over a
// mocked fetch; no plugin, no network).
jest.mock('../src/lib/config', () => ({
  ...jest.requireActual('../src/lib/config'),
  getConfig: jest.fn(),
  getUserEnabledApiKeys: jest.fn(() => null),
}));
jest.mock('../src/lib/admin-config-mutation', () => ({
  persistAdminConfigMutation: jest.fn(),
}));
jest.mock('../src/lib/search-expansion', () => ({
  ...jest.requireActual('../src/lib/search-expansion'),
  findApiSite: jest.fn(async () => ({})),
}));
jest.mock('../src/lib/tvbox/parser', () => ({
  ...jest.requireActual('../src/lib/tvbox/parser'),
  inspectSubscription: jest.fn(),
}));

const { createCipheriv, createHmac } = require('node:crypto');
const { NextRequest } = require('next/server');

const { getConfig } = require('../src/lib/config');
const {
  persistAdminConfigMutation,
} = require('../src/lib/admin-config-mutation');
const {
  declaredMd5,
  inspectSubscription,
  unwrapSubscription,
} = require('../src/lib/tvbox/parser');
const { handleTvbox, handleBridgeConnect } = require('../src/lib/tvbox/admin');
const {
  bindManagedApproval,
  managedApplySettled,
} = require('../src/lib/tvbox/bridge-managed');
const {
  bridgeApiSites,
  bridgeSiteKey,
  bridgeStageSnapshot,
} = require('../src/lib/tvbox/source-adapters');
const {
  GET: bridgeGET,
  POST: bridgePOST,
} = require('../src/app/api/admin/tvbox/bridge/route');
const {
  POST: activityPOST,
} = require('../src/app/api/playback/activity/route');

const PASSWORD = 'managed-test-password';
const OWNER = 'owner-fixture';
const CONFIG_ID = 'home';
const BRIDGE = 'http://bridge.internal:8080';
const PLUGIN_SHA = 'c'.repeat(64);
const MD5 = 'd'.repeat(32);
const OLD_IDENTITY = 'sha256:' + '1'.repeat(64);
const NEW_IDENTITY = 'sha256:' + '2'.repeat(64);
const SUB_URL = 'https://config.example/tv?token=sub-secret';
const id = (n) => 'tvb_' + String(n).repeat(64);

const site = (n, key, extra) => ({
  id: id(n),
  key,
  name: key,
  type: 3,
  category: 'bridge',
  reason: '插件站点，需要 Bridge 运行',
  stage: 'unverified',
  dependencies: [],
  searchable: true,
  runtime: 'csp',
  pluginMd5: MD5,
  ...extra,
});
const parsedSites = [
  {
    id: id(1),
    key: 'cms',
    name: '采集站',
    type: 1,
    api: 'https://cms.example/api.php/provide/vod',
    category: 'cms',
    reason: 'JSON CMS 候选',
    stage: 'unverified',
    dependencies: [],
  },
  site(2, '比特', { cspApi: 'csp_BttwooGuard' }),
  site(3, '糯米', { cspApi: 'csp_NmyswvGuard', ext: 'secret-ext-value' }),
  site(4, '网盘', { cspApi: 'csp_AliPanGuard' }),
  site(5, '虎牙js', { runtime: 'js' }),
];

let db;
let env;
let session;
let bridge;

function initial() {
  return {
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
    // The existing single-site deployment, approved manually.
    TvboxBridgeConfig: {
      enabled: true,
      autoRecovery: false,
      configId: CONFIG_ID,
      revision: 1,
      identity: OLD_IDENTITY,
      updatedAt: '2026-12-13T00:00:00.000Z',
      sources: [
        {
          id: 'BttwooGuard',
          key: bridgeSiteKey(CONFIG_ID, 'BttwooGuard'),
          name: '比特',
        },
      ],
    },
  };
}

/** A minimal Bridge: plan verdicts, apply, registry. */
function fakeBridge() {
  const state = {
    revision: 1,
    identity: OLD_IDENTITY,
    fingerprint: undefined,
    sources: [{ sourceId: 'BttwooGuard', name: '比特' }],
    applyResult: 'ok',
    applied: [],
    planned: [],
  };
  const verdict = (entry) => {
    if (/Pan/.test(entry.api))
      return {
        status: 'skip',
        code: 'netdisk',
        reason: '网盘或磁力类站点暂不支持',
      };
    if (entry.pluginMd5 !== MD5)
      return { status: 'skip', code: 'plugin-mismatch', reason: '插件不同' };
    return { status: 'ok', sourceId: entry.api.slice(4) };
  };
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  state.fetch = jest.fn(async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (state.down) throw new TypeError('fetch failed');
    if (path === '/v1/health')
      return json({ ready: true, version: 'meow-test' });
    if (path === '/v1/config/plan') {
      state.planned.push(body);
      return json({
        plugin: { sha256: PLUGIN_SHA },
        revision: state.revision,
        sites: body.sites.map((entry) => ({
          upstreamKey: entry.upstreamKey,
          ...verdict(entry),
        })),
      });
    }
    if (path === '/v1/config') {
      state.applied.push(body);
      if (state.applyResult !== 'ok')
        return json(
          { code: 'apply-failed', reason: 'not-ready', rolledBack: true },
          502,
        );
      state.revision += 1;
      state.identity = NEW_IDENTITY;
      state.fingerprint = body.fingerprint;
      state.sources = body.sites.map((entry) => ({
        sourceId: entry.api.slice(4),
        upstreamKey: entry.upstreamKey,
        name: entry.name,
        capabilities: { search: true, detail: true, play: true },
      }));
      return json({ revision: state.revision, identity: state.identity });
    }
    if (path === '/v1/sources')
      return json({
        configId: CONFIG_ID,
        revision: state.revision,
        identity: state.identity,
        pluginVerified: true,
        plugin: { sha256: state.pluginSha || PLUGIN_SHA },
        managed: {
          enabled: true,
          active: Boolean(state.fingerprint),
          fingerprint: state.fingerprint,
        },
        sources: state.sources.map((source) => ({
          capabilities: { search: true, detail: true, play: true },
          ...source,
        })),
      });
    throw new Error(`unexpected ${path}`);
  });
  return state;
}

beforeEach(() => {
  env = { ...process.env };
  Object.assign(process.env, {
    PASSWORD,
    USERNAME: OWNER,
    NEXT_PUBLIC_STORAGE_TYPE: 'redis',
    TVBOX_BRIDGE_URL: BRIDGE,
    TVBOX_BRIDGE_TOKEN: 'bridge-token-0123456789',
    TVBOX_BRIDGE_CONFIG_ID: CONFIG_ID,
  });
  db = initial();
  session = undefined;
  jest.clearAllMocks();
  globalThis.decotvBridgeStages?.clear();
  if (globalThis.decotvTvboxBridgeV2) {
    globalThis.decotvTvboxBridgeV2.identity = undefined;
    globalThis.decotvTvboxBridgeV2.health = undefined;
    globalThis.decotvTvboxBridgeV2.failures = 0;
    globalThis.decotvTvboxBridgeV2.openUntil = 0;
  }
  getConfig.mockImplementation(async () => structuredClone(db));
  persistAdminConfigMutation.mockImplementation(async (next) => {
    if (next.configRevision !== db.configRevision)
      throw new Error('配置版本冲突');
    db = { ...structuredClone(next), configRevision: db.configRevision + 1 };
    return db;
  });
  inspectSubscription.mockResolvedValue({
    digest: 'digest',
    sites: parsedSites,
    issues: [],
  });
  bridge = fakeBridge();
  global.fetch = bridge.fetch;
});
afterEach(() => {
  process.env = env;
});

function request(path, { method = 'POST', body } = {}) {
  const signature = createHmac('sha256', PASSWORD).update(OWNER).digest('hex');
  const req = new NextRequest(`http://localhost:3000${path}`, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
    headers: { Origin: 'http://localhost:3000' },
  });
  req.cookies.set(
    'auth',
    encodeURIComponent(JSON.stringify({ username: OWNER, signature })),
  );
  if (session) req.cookies.set('decotv-tvbox-session', session);
  return req;
}
async function tvbox(action, body) {
  const response = await handleTvbox(
    request(`/api/admin/tvbox/${action}`, { body }),
    action,
  );
  session ||= response.cookies.get('decotv-tvbox-session')?.value;
  return { status: response.status, data: await response.json() };
}
async function connect(body) {
  const response = await handleBridgeConnect(
    request('/api/admin/tvbox/bridge/connect', { body }),
  );
  return { status: response.status, data: await response.json() };
}
async function admin(method = 'GET', body) {
  const response = await (method === 'GET' ? bridgeGET : bridgePOST)(
    request('/api/admin/tvbox/bridge', { method, body }),
  );
  return { status: response.status, data: await response.json() };
}
/** Preview + save the subscription, as the admin page does. */
async function importSubscription(name = '饭太硬') {
  const { data } = await tvbox('preview', {
    name,
    url: SUB_URL,
    enabled: true,
  });
  const saved = await tvbox('commit', {
    previewId: data.preview.id,
    selectedIds: [],
  });
  expect(saved.status).toBe(200);
  return data.preview;
}

describe('subscription decoding', () => {
  test('image-wrapped base64 and FongMi AES-CBC subscriptions decode to JSON', () => {
    const json = JSON.stringify({ spider: './a.jar;md5;' + MD5, sites: [] });
    const image = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      Buffer.from('JFIFbinary\x00\x01', 'latin1'),
      Buffer.from('abcd1234**' + Buffer.from(json).toString('base64')),
    ]);
    expect(Buffer.from(unwrapSubscription(image)).toString()).toBe(json);

    const key = 'k3y';
    const iv = '1702353158000'; // 13 characters, as the client's iv field
    const pad = (v) => Buffer.from(v + '0000000000000000'.slice(v.length));
    const cipher = createCipheriv('aes-128-cbc', pad(key), pad(iv));
    const body = Buffer.concat([cipher.update(json), cipher.final()]).toString(
      'hex',
    );
    const wrapped =
      Buffer.from(`$#${key}#$`).toString('hex') +
      body +
      Buffer.from(iv).toString('hex');
    expect(wrapped.startsWith('2423')).toBe(true);
    expect(
      Buffer.from(unwrapSubscription(Buffer.from(wrapped))).toString(),
    ).toBe(json);
    // Image + base64 + CBC layered, as some mirrors serve it.
    const layered = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from('zzzzzzzz**' + Buffer.from(wrapped).toString('base64')),
    ]);
    expect(Buffer.from(unwrapSubscription(layered)).toString()).toBe(json);
    // Plain JSON is untouched.
    expect(unwrapSubscription(Buffer.from(json))).toEqual(Buffer.from(json));
    expect(declaredMd5('https://x/y.png;md5;?' + MD5.toUpperCase() + '?')).toBe(
      MD5,
    );
    expect(declaredMd5('https://x/y.jar')).toBeUndefined();
  });
});

describe('preview classifies plugin sites against the live Bridge', () => {
  test('category and Bridge verdict are separate; raw ext, key and plugin MD5 stay server-side', async () => {
    const { data } = await tvbox('preview', {
      name: '饭太硬',
      url: SUB_URL,
      enabled: true,
    });
    const rows = Object.fromEntries(
      data.preview.sites.map((row) => [row.name, row]),
    );
    expect(rows['采集站'].category).toBe('cms');
    expect(rows['采集站'].bridge).toBeUndefined();
    expect(rows['比特'].bridge).toEqual({ status: 'compatible' });
    expect(rows['糯米'].bridge).toEqual({ status: 'compatible' });
    expect(rows['网盘'].bridge).toMatchObject({
      status: 'skipped',
      reason: '网盘或磁力类站点暂不支持',
    });
    expect(rows['虎牙js'].bridge).toMatchObject({
      status: 'skipped',
      reason: expect.stringMatching(/JS/),
    });
    const text = JSON.stringify(data);
    expect(text).not.toContain('secret-ext-value');
    expect(text).not.toContain(MD5);
    expect(text).not.toContain('sub-secret');
    // The Bridge never receives JS sites or sees the subscription address.
    expect(bridge.planned[0].sites.map((s) => s.upstreamKey)).toEqual([
      '比特',
      '糯米',
      '网盘',
    ]);
    expect(JSON.stringify(bridge.planned)).not.toContain('sub-secret');
  });

  test('Bridge offline: plugin rows say so and CMS rows are unaffected', async () => {
    bridge.down = true;
    const { status, data } = await tvbox('preview', {
      name: '饭太硬',
      url: SUB_URL,
      enabled: true,
    });
    expect(status).toBe(200);
    const rows = Object.fromEntries(
      data.preview.sites.map((row) => [row.name, row]),
    );
    expect(rows['比特'].bridge).toMatchObject({ status: 'offline' });
    expect(rows['采集站'].category).toBe('cms');
  });
});

describe('one confirmation connects several plugin sites', () => {
  test('connect -> apply -> bind; sites enter search and playback; legacy approval kept until bound', async () => {
    const preview = await importSubscription();
    const pick = [id(2), id(3)];
    const adminVersion = db.TvboxBridgeConfig.updatedAt;
    const accepted = await connect({
      previewId: preview.id,
      selectedIds: pick,
      adminVersion,
    });
    expect(accepted.status).toBe(202);
    // Until the Bridge runs the new version the old approval keeps working.
    expect(
      bridgeApiSites(db, { revision: 1, identity: OLD_IDENTITY }),
    ).toHaveLength(1);
    await managedApplySettled();

    const [apply] = bridge.applied;
    expect(apply.baseRevision).toBe(1);
    expect(apply.sites.map((s) => [s.upstreamKey, s.api, s.ext])).toEqual([
      ['比特', 'csp_BttwooGuard', ''],
      ['糯米', 'csp_NmyswvGuard', 'secret-ext-value'],
    ]);
    const saved = db.TvboxBridgeConfig;
    expect(saved.managed).toMatchObject({
      state: 'active',
      pluginSha256: PLUGIN_SHA,
    });
    expect(saved.managed.fingerprint).toBe(apply.fingerprint);
    expect(saved.revision).toBe(2);
    expect(saved.identity).toBe(NEW_IDENTITY);
    expect(saved.enabled).toBe(true);
    expect(saved.sources.map((s) => [s.id, s.key])).toEqual([
      ['BttwooGuard', bridgeSiteKey(CONFIG_ID, 'BttwooGuard')],
      ['NmyswvGuard', bridgeSiteKey(CONFIG_ID, 'NmyswvGuard')],
    ]);
    // The existing 比特 source key (and so its playback history) is unchanged.
    expect(saved.sources[0].key).toBe(
      initial().TvboxBridgeConfig.sources[0].key,
    );
    const sites = bridgeApiSites(db, { revision: 2, identity: NEW_IDENTITY });
    expect(sites.map((s) => s.bridgeSourceId)).toEqual([
      'BttwooGuard',
      'NmyswvGuard',
    ]);
    // The previous identity no longer executes anything.
    expect(
      bridgeApiSites(db, { revision: 1, identity: OLD_IDENTITY }),
    ).toHaveLength(0);

    const status = await admin();
    expect(status.data.approval).toBe('current');
    expect(status.data.applying).toBe(false);
  });

  test('a failed apply keeps the previous approval and reports why', async () => {
    const preview = await importSubscription();
    bridge.applyResult = 'fail';
    await connect({
      previewId: preview.id,
      selectedIds: [id(2), id(3)],
      adminVersion: db.TvboxBridgeConfig.updatedAt,
    });
    await managedApplySettled();
    const saved = db.TvboxBridgeConfig;
    expect(saved.lastFailure).toMatchObject({
      code: 'apply-failed',
      rolledBack: true,
    });
    expect(saved.identity).toBe(OLD_IDENTITY);
    expect(
      bridgeApiSites(db, { revision: 1, identity: OLD_IDENTITY }),
    ).toHaveLength(1);
    const status = await admin();
    expect(status.data.managedError).toMatch(/已恢复上一版本/);
  });

  test('incompatible or stale selections, a second plugin subscription and local mode are refused', async () => {
    const preview = await importSubscription();
    const adminVersion = db.TvboxBridgeConfig.updatedAt;
    expect(
      (
        await connect({
          previewId: preview.id,
          selectedIds: [id(4)],
          adminVersion,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await connect({
          previewId: preview.id,
          selectedIds: [id(2)],
          adminVersion: 'old',
        })
      ).status,
    ).toBe(409);
    // The Bridge changed its mind since the preview (e.g. plugin replaced).
    const realFetch = bridge.fetch.getMockImplementation();
    bridge.fetch.mockImplementation(async (url, init) => {
      if (new URL(url).pathname === '/v1/config/plan') {
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            plugin: { sha256: PLUGIN_SHA },
            revision: 1,
            sites: body.sites.map((s) => ({
              upstreamKey: s.upstreamKey,
              status: 'skip',
              code: 'plugin-mismatch',
            })),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return realFetch(url, init);
    });
    expect(
      (
        await connect({
          previewId: preview.id,
          selectedIds: [id(2)],
          adminVersion,
        })
      ).status,
    ).toBe(409);
    bridge.fetch.mockImplementation(realFetch);
    expect(bridge.applied).toHaveLength(0);

    await connect({
      previewId: preview.id,
      selectedIds: [id(2)],
      adminVersion,
    });
    await managedApplySettled();
    const other = await importSubscription('另一个');
    const refused = await connect({
      previewId: other.id,
      selectedIds: [id(3)],
      adminVersion: db.TvboxBridgeConfig.updatedAt,
    });
    expect(refused.status).toBe(409);
    expect(refused.data.error).toMatch(/饭太硬/);
  });
});

describe('revocation wins over binds, refreshes and rollbacks', () => {
  async function connected() {
    const preview = await importSubscription();
    await connect({
      previewId: preview.id,
      selectedIds: [id(2), id(3)],
      adminVersion: db.TvboxBridgeConfig.updatedAt,
    });
    await managedApplySettled();
    return preview;
  }

  test('revoking one site removes it from the managed list; a later bind does not restore it', async () => {
    await connected();
    const revoke = await admin('POST', {
      action: 'restrict',
      revoke: ['NmyswvGuard'],
      adminVersion: db.TvboxBridgeConfig.updatedAt,
    });
    expect(revoke.status).toBe(200);
    expect(db.TvboxBridgeConfig.sources.map((s) => s.id)).toEqual([
      'BttwooGuard',
    ]);
    expect(db.TvboxBridgeConfig.managed.revoked).toEqual([id(3)]);
    // Bridge restarts with a new identity for the same request.
    bridge.identity = 'sha256:' + '3'.repeat(64);
    bridge.revision = 3;
    const status = await admin();
    expect(status.data.approval).toBe('stale');
    expect(db.TvboxBridgeConfig.identity).toBe(NEW_IDENTITY);
    expect(db.TvboxBridgeConfig.sources.map((s) => s.id)).toEqual([
      'BttwooGuard',
    ]);
    // A new preview keeps the stopped site unchecked by default.
    const { data } = await tvbox('preview', {
      subscriptionId: db.TvboxBridgeConfig.managed.subscriptionId,
      name: '饭太硬',
      url: SUB_URL,
      enabled: true,
    });
    const row = data.preview.sites.find((s) => s.id === id(3));
    expect(row.bridge).toEqual({ status: 'compatible', disabled: true });
  });

  test('a changed plugin is never bound automatically', async () => {
    await connected();
    bridge.pluginSha = 'e'.repeat(64);
    bridge.identity = 'sha256:' + '4'.repeat(64);
    const status = await admin();
    expect(status.data.approval).toBe('stale');
    expect(status.data.pluginChanged).toBe(true);
    expect(db.TvboxBridgeConfig.identity).toBe(NEW_IDENTITY);
    expect(
      bridgeApiSites(db, { revision: 2, identity: bridge.identity }),
    ).toHaveLength(0);
  });

  test('disabling the plugin subscription stops its sites immediately', async () => {
    await connected();
    const subscriptionId = db.TvboxBridgeConfig.managed.subscriptionId;
    const { data } = await tvbox('preview', {
      subscriptionId,
      operation: 'toggle',
      enabled: false,
    });
    expect(
      (await tvbox('commit', { previewId: data.preview.id, selectedIds: [] }))
        .status,
    ).toBe(200);
    expect(db.TvboxBridgeConfig.sources).toEqual([]);
    expect(db.TvboxBridgeConfig.managed.sites).toEqual([]);
    expect(bridgeApiSites(db, { revision: 2, identity: NEW_IDENTITY })).toEqual(
      [],
    );
  });

  test('bindManagedApproval only binds the exact request on the confirmed plugin', () => {
    const saved = {
      ...initial().TvboxBridgeConfig,
      managed: {
        subscriptionId: 'tvbox_x',
        subscriptionName: 'x',
        pluginSha256: PLUGIN_SHA,
        fingerprint: 'f'.repeat(64),
        state: 'applying',
        requestedAt: '2026-12-14T00:00:00.000Z',
        sites: [{ siteId: id(2), sourceId: 'BttwooGuard', name: '比特' }],
      },
    };
    const registry = {
      configId: CONFIG_ID,
      revision: 2,
      identity: NEW_IDENTITY,
      plugin: { sha256: PLUGIN_SHA },
      managed: { enabled: true, active: true, fingerprint: 'f'.repeat(64) },
      sources: [
        { id: 'BttwooGuard', name: '比特' },
        // Eligible in the registry but never confirmed: not approved.
        { id: 'Extra', name: 'Extra' },
      ],
    };
    expect(
      bindManagedApproval(saved, registry).sources.map((s) => s.id),
    ).toEqual(['BttwooGuard']);
    expect(
      bindManagedApproval(saved, {
        ...registry,
        managed: { ...registry.managed, fingerprint: '0'.repeat(64) },
      }),
    ).toBeUndefined();
    expect(
      bindManagedApproval(saved, {
        ...registry,
        plugin: { sha256: '0'.repeat(64) },
      }),
    ).toBeUndefined();
    expect(
      bindManagedApproval(saved, {
        ...registry,
        managed: { enabled: true, active: false },
      }),
    ).toBeUndefined();
    expect(
      bindManagedApproval(
        { ...saved, managed: { ...saved.managed, state: 'failed' } },
        registry,
      ),
    ).toBeUndefined();
    // A site the runtime could not register stays out.
    expect(
      bindManagedApproval(saved, {
        ...registry,
        sources: [{ id: 'BttwooGuard', name: '比特', reason: '运行时未注册' }],
      }).sources,
    ).toEqual([]);
  });
});

describe('real-playback evidence', () => {
  async function report(body) {
    const signature = createHmac('sha256', PASSWORD)
      .update(OWNER)
      .digest('hex');
    const req = new NextRequest('http://localhost:3000/api/playback/activity', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
    req.cookies.set(
      'auth',
      encodeURIComponent(JSON.stringify({ username: OWNER, signature })),
    );
    return activityPOST(req);
  }

  test('only two consecutive reports of a playing video with frames count as played', async () => {
    const key = bridgeSiteKey(CONFIG_ID, 'BttwooGuard');
    const { identityTag } = require('../src/lib/tvbox/source-adapters');
    require('../src/lib/search-expansion').findApiSite.mockResolvedValue({
      bridgeIdentity: OLD_IDENTITY,
      bridgeRevision: 1,
    });
    const sample = {
      id: 'w1',
      source: key,
      playing: true,
      height: 1080,
      version: '1.' + identityTag(OLD_IDENTITY),
      advanced: true,
    };
    const clock = jest.spyOn(Date, 'now');
    let now = Date.now();
    let seq = 0;
    const send = async (extra = {}, delay = 10000) => {
      clock.mockReturnValue((now += delay));
      await report({ ...sample, seq: ++seq, ...extra });
    };
    try {
      await send();
      await send({ seq: 1 });
      await send({ advanced: false });
      await send();
      await send({ playing: false });
      await send();
      await send({ version: '0.old' });
      await send();
      await send({}, 30000);
      await send({ source: bridgeSiteKey(CONFIG_ID, 'other') });
      await send();
      await send({}, 100);
      expect(bridgeStageSnapshot()[key]?.played).toBeUndefined();
      await send();
      expect(bridgeStageSnapshot()[key].played.ok).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
});

const submit = (preview, extra = {}) =>
  connect({
    previewId: preview.id,
    selectedIds: [id(2)],
    adminVersion: db.TvboxBridgeConfig.updatedAt,
    ...extra,
  });
test('uncommitted, disabled, replayed and manually stopped selections never launch', async () => {
  const {
    data: { preview },
  } = await tvbox('preview', {
    name: 'disabled',
    url: SUB_URL,
    enabled: false,
  });
  await tvbox('commit', { previewId: preview.id, selectedIds: [] });
  expect((await submit(preview)).status).toBe(409);
  const a = await importSubscription();
  const sub = {
    subscriptionId: a.subscriptionId,
    name: '饭太硬',
    url: SUB_URL,
  };
  const fresh = (await tvbox('preview', { ...sub, enabled: true })).data
    .preview;
  expect((await submit(fresh)).status).toBe(409);
  await submit(a);
  await managedApplySettled();
  const off = (await tvbox('preview', { ...sub, enabled: false })).data.preview;
  await tvbox('commit', { previewId: off.id, selectedIds: [] });
  expect(db.TvboxBridgeConfig.sources).toEqual([]);
  expect((await submit(a)).status).toBe(409);
  await admin('POST', {
    action: 'restrict',
    enabled: false,
    adminVersion: db.TvboxBridgeConfig.updatedAt,
  });
  expect(
    (await submit(await importSubscription('new'), { replace: true })).status,
  ).toBe(409);
  expect(bridge.applied).toHaveLength(1);
});
test('replacement preserves A on rollback and switches only on success', async () => {
  const a = await importSubscription();
  await submit(a);
  await managedApplySettled();
  const old = structuredClone(db.TvboxBridgeConfig);
  bridge.applyResult = 'fail';
  const replace = { replace: true, selectedIds: [id(3)] };
  await submit(await importSubscription('B'), replace);
  await managedApplySettled();
  expect(db.TvboxBridgeConfig.managed).toEqual(old.managed);
  expect(db.TvboxBridgeConfig.sources).toEqual(old.sources);
  expect((await admin()).data.managedError).toContain('已恢复');
  bridge.applyResult = 'ok';
  await submit(await importSubscription('C'), replace);
  await managedApplySettled();
  expect(db.TvboxBridgeConfig.sources.map((s) => s.id)).toEqual([
    'NmyswvGuard',
  ]);
  expect(bridgeApiSites(db, old)).toEqual([]);
});
test.each(['read', 'response', 'restart', 'revoke', 'disable', 'undelivered'])(
  'reconcile %s without a second launch',
  async (mode) => {
    const a = await importSubscription();
    const original = bridge.fetch.getMockImplementation();
    let first = true,
      pending;
    bridge.fetch.mockImplementation(async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/config' && mode === 'undelivered') throw new Error();
      const response = await original(url, init);
      if (path === '/v1/config') {
        pending = structuredClone(db);
        if (mode === 'response') throw new Error();
        if (mode === 'revoke' || mode === 'disable')
          await admin('POST', {
            action: 'restrict',
            adminVersion: db.TvboxBridgeConfig.updatedAt,
            ...(mode === 'disable'
              ? { enabled: false }
              : { revoke: ['BttwooGuard'] }),
          });
      }
      if (path === '/v1/sources' && first && mode === 'read') {
        first = false;
        throw new Error();
      }
      return response;
    });
    await submit(a);
    await managedApplySettled();
    if (mode === 'restart') {
      db = pending;
      require('../src/lib/tvbox/bridge-managed').startManagedApply();
      await managedApplySettled();
    }
    expect(bridge.applied.length).toBe(mode === 'undelivered' ? 0 : 1);
    expect(db.TvboxBridgeConfig.pending).toBeUndefined();
    if (['revoke', 'disable', 'undelivered'].includes(mode))
      expect(db.TvboxBridgeConfig.identity).toBe(OLD_IDENTITY);
    else expect(db.TvboxBridgeConfig.managed.state).toBe('active');
  },
);
test('rollback messages require confirmed approvals', () => {
  const { managedErrorText } = require('../src/lib/tvbox/bridge-managed');
  const saved = db.TvboxBridgeConfig;
  const remote = structuredClone(saved);
  saved.lastFailure = { hadPrevious: true, code: 'apply-failed' };
  expect(managedErrorText(saved, remote)).toContain('待确认');
  saved.lastFailure.rolledBack = false;
  expect(managedErrorText(saved, remote)).toContain('恢复失败');
  saved.lastFailure.rolledBack = true;
  remote.identity = NEW_IDENTITY;
  expect(managedErrorText(saved, remote)).toContain('未核实');
  saved.lastFailure.hadPrevious = false;
  expect(managedErrorText(saved, remote)).toContain('首次');
});
test('a failed same-subscription update remains owned and removable, then can be explicitly enabled', async () => {
  const first = await importSubscription();
  await submit(first);
  await managedApplySettled();
  const original = structuredClone(db.TvboxBridgeConfig.managed);
  const refresh = async (enabled, operation = 'refresh') => {
    const {
      data: { preview },
    } = await tvbox('preview', {
      subscriptionId: first.subscriptionId,
      name: '饭太硬',
      url: SUB_URL,
      enabled,
      operation,
    });
    expect(
      (await tvbox('commit', { previewId: preview.id, selectedIds: [] }))
        .status,
    ).toBe(200);
    return preview;
  };
  bridge.applyResult = 'fail';
  await submit(await refresh(true), { selectedIds: [id(3)] });
  await managedApplySettled();
  expect(db.TvboxBridgeConfig.managed).toEqual(original);
  await refresh(false);
  expect(db.TvboxBridgeConfig.sources).toEqual([]);
  bridge.applyResult = 'ok';
  expect((await submit(await refresh(true))).status).toBe(202);
  await managedApplySettled();
  expect(db.TvboxBridgeConfig.sources).toHaveLength(1);
  await refresh(false, 'delete');
  expect(db.TvboxBridgeConfig.sources).toEqual([]);
});
test('revocation during a failed replacement wins over rollback', async () => {
  await submit(await importSubscription());
  await managedApplySettled();
  const original = bridge.fetch.getMockImplementation();
  bridge.applyResult = 'fail';
  bridge.fetch.mockImplementation(async (url, init) => {
    if (new URL(url).pathname === '/v1/config')
      await admin('POST', {
        action: 'restrict',
        revoke: ['BttwooGuard'],
        adminVersion: db.TvboxBridgeConfig.updatedAt,
      });
    return original(url, init);
  });
  await submit(await importSubscription('replace'), { replace: true });
  await managedApplySettled();
  expect(db.TvboxBridgeConfig.sources).toEqual([]);
  expect(db.TvboxBridgeConfig.managed.revoked).toEqual([id(2)]);
  expect((await admin()).data.managedError).not.toContain('已恢复');
});
test.each(['identity', 'key', 'revision', 'plugin', 'clear'])(
  'late %s mismatch cannot widen approvals',
  async (mode) => {
    const original = bridge.fetch.getMockImplementation();
    bridge.fetch.mockImplementation(async (url, init) => {
      const result = await original(url, init);
      if (new URL(url).pathname === '/v1/config') {
        if (mode === 'identity') bridge.identity = OLD_IDENTITY;
        if (mode === 'key') bridge.sources[0].upstreamKey = 'different';
        if (mode === 'revision') bridge.revision++;
        if (mode === 'plugin') bridge.pluginSha = 'f'.repeat(64);
        if (mode === 'clear')
          await admin('POST', {
            action: 'restrict',
            clear: true,
            adminVersion: db.TvboxBridgeConfig.updatedAt,
          });
      }
      return result;
    });
    await submit(await importSubscription());
    await managedApplySettled();
    expect(db.TvboxBridgeConfig.managed).toBeUndefined();
    expect(db.TvboxBridgeConfig.sources.length).toBe(mode === 'clear' ? 0 : 1);
  },
);
test('an unexplained partial registry after a lost response cannot replace the previous approval', async () => {
  const original = bridge.fetch.getMockImplementation();
  bridge.fetch.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (new URL(url).pathname === '/v1/config') {
      bridge.sources[0].reasonCode = 'runtime-missing';
      bridge.sources[0].unavailableReason = '未注册';
      throw new Error();
    }
    return response;
  });
  await submit(await importSubscription(), { selectedIds: [id(2), id(3)] });
  await managedApplySettled();
  expect(db.TvboxBridgeConfig.identity).toBe(OLD_IDENTITY);
  expect(db.TvboxBridgeConfig.lastFailure.code).toBe('registry-mismatch');
});
