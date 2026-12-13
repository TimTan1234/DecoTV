/** @jest-environment node */
jest.mock('../src/lib/config', () => ({
  getConfig: jest.fn(),
  API_CONFIG: { search: { headers: {} } },
}));
jest.mock('../src/lib/admin-config-mutation', () => ({
  persistAdminConfigMutation: jest.fn(),
}));
jest.mock('../src/lib/tvbox/parser', () => ({
  ...jest.requireActual('../src/lib/tvbox/parser'),
  inspectSubscription: jest.fn(),
}));
jest.mock('../src/lib/tvbox/cms', () => ({
  CMS_VALIDATION_LIMIT: 8,
  verifyCms: jest.fn(),
}));
const { NextRequest } = require('next/server');
const { createHmac } = require('node:crypto');
const { handleTvbox } = require('../src/lib/tvbox/admin');
const { createSnapshotRegistry } = require('../src/lib/tvbox/snapshots');
const { assertDecotvConfig } = require('../src/lib/source-pool');
const { getConfig } = require('../src/lib/config');
const {
  persistAdminConfigMutation,
} = require('../src/lib/admin-config-mutation');
const { inspectSubscription } = require('../src/lib/tvbox/parser');
const { verifyCms } = require('../src/lib/tvbox/cms');
const password = 'test-only-password';
const id = 'tvb_' + 'a'.repeat(64);
const api = 'https://cms.example/api?token=fixture-secret';
const draft = {
  name: 'Fixture',
  url: 'https://config.example/tvbox.json?token=another-secret',
  enabled: true,
};
const fixtureSite = {
  id,
  name: 'Sample',
  key: 'raw-secret-key',
  host: 'cms.example',
  api,
  category: 'cms',
  type: 1,
  reason: 'pending',
  stage: 'unverified',
  ext: 'sensitive',
  dependencies: [],
};
const initial = () => ({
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
});
let db;
let env;
let session;

beforeEach(() => {
  env = { ...process.env };
  Object.assign(process.env, {
    PASSWORD: password,
    USERNAME: 'owner-fixture',
    NEXT_PUBLIC_STORAGE_TYPE: 'localstorage',
  });
  delete process.env.REDIS_URL;
  delete process.env.KV_REST_API_URL;
  db = initial();
  session = undefined;
  jest.clearAllMocks();
  getConfig.mockImplementation(async () => structuredClone(db));
  persistAdminConfigMutation.mockImplementation(async (next) => {
    if (next.configRevision !== db.configRevision)
      throw new Error('配置版本冲突');
    db = { ...next, configRevision: db.configRevision + 1 };
    return db;
  });
  inspectSubscription.mockResolvedValue({
    digest: 'digest',
    sites: [fixtureSite],
    issues: [],
  });
  verifyCms.mockResolvedValue({
    stage: 'episodes-verified',
    reason: 'fixture structural result',
  });
});
afterEach(() => {
  process.env = env;
});

function cookie(name) {
  const signature = createHmac('sha256', password).update(name).digest('hex');
  return { username: name, signature };
}

async function send(
  action,
  body,
  {
    login = process.env.NEXT_PUBLIC_STORAGE_TYPE === 'localstorage'
      ? { password }
      : cookie('owner-fixture'),
    browser = session,
    origin = 'http://localhost:9999',
  } = {},
) {
  const request = new NextRequest(
    `http://localhost:9999/api/admin/tvbox/${action}`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { Origin: origin },
    },
  );
  if (login)
    request.cookies.set('auth', encodeURIComponent(JSON.stringify(login)));
  if (browser) request.cookies.set('decotv-tvbox-session', browser);
  const response = await handleTvbox(request, action);
  session ||= response.cookies.get('decotv-tvbox-session')?.value;
  return { status: response.status, data: await response.json() };
}

test('requires an authenticated owner and rejects a cross-origin preview', async () => {
  expect((await send('preview', draft, { login: null })).status).toBe(403);
  expect(
    (await send('preview', draft, { origin: 'https://another.example' }))
      .status,
  ).toBe(403);
  process.env.NEXT_PUBLIC_STORAGE_TYPE = 'redis';
  expect(
    (await send('preview', draft, { login: cookie('other-user') })).status,
  ).toBe(403);
  expect(
    (
      await send('preview', draft, {
        login: { username: 'owner-fixture', signature: '0'.repeat(64) },
      })
    ).status,
  ).toBe(403);
  expect(inspectSubscription).not.toHaveBeenCalled();
});

test('local signed save is browser scoped, prevents arbitrary IDs, and survives page refresh', async () => {
  const first = await send('preview', draft);
  const serialized = JSON.stringify(first.data);
  expect(serialized).not.toMatch(
    /fixture-secret|another-secret|raw-secret-key|sensitive/,
  );
  const previewId = first.data.preview.id;
  const selectedIds = [id];
  expect(
    (
      await send(
        'commit',
        { previewId, selectedIds },
        { browser: '00000000-0000-0000-0000-000000000000' },
      )
    ).status,
  ).toBe(410);
  expect(
    (
      await send('commit', {
        previewId,
        selectedIds: ['tvb_' + 'b'.repeat(64)],
      })
    ).status,
  ).toBe(400);
  expect((await send('commit', { previewId, selectedIds })).status).toBe(400);
  expect(
    (await send('preview', { previewId, selectedIds, query: 'Fixture' })).data
      .preview.sites[0].stage,
  ).toBe('episodes-verified');
  const saved = await send('commit', { previewId, selectedIds });
  expect(saved.data.local.state.subscriptions[0].lastListing[0].api).toBe(api);
  expect(persistAdminConfigMutation).not.toHaveBeenCalled();
  expect((await send('commit', { previewId, selectedIds })).data).toEqual(
    saved.data,
  );
  session = undefined;
  const refresh = await send('preview', {
    subscriptionId: first.data.preview.subscriptionId,
    local: saved.data.local,
  });
  expect(refresh.status).toBe(200);
  expect(refresh.data.preview.sites[0].change).toBe('unchanged');
  const tampered = {
    ...saved.data.local,
    state: { ...saved.data.local.state, revision: 99 },
  };
  expect((await send('preview', { ...draft, local: tampered })).status).toBe(
    400,
  );
});

test('database commits stage a verified CMS, reject stale concurrent saves and deduplicate retries', async () => {
  process.env.NEXT_PUBLIC_STORAGE_TYPE = 'redis';
  const a = (await send('preview', draft)).data.preview;
  const b = (await send('preview', draft)).data.preview;
  expect(db.SourcePool).toEqual([]);
  expect(
    (
      await send('preview', {
        previewId: a.id,
        selectedIds: [id],
        query: 'Fixture',
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await send('commit', {
        previewId: a.id,
        selectedIds: [id],
        api: 'http://127.0.0.1/',
      })
    ).status,
  ).toBe(400);
  expect(
    (await send('commit', { previewId: a.id, selectedIds: [id] })).status,
  ).toBe(200);
  expect(
    (await send('commit', { previewId: b.id, selectedIds: [] })).status,
  ).toBe(409);
  expect(
    (await send('commit', { previewId: a.id, selectedIds: [id] })).status,
  ).toBe(200);
  expect(db.SourceConfig).toEqual([]);
  expect(db.SourcePool[0]).toMatchObject({ api, playbackStatus: 'unverified' });
  expect(persistAdminConfigMutation).toHaveBeenCalledTimes(1);
});

test('401 or partial refresh produces diagnostics and preserves the last valid database listing', async () => {
  process.env.NEXT_PUBLIC_STORAGE_TYPE = 'redis';
  const original = (await send('preview', draft)).data.preview;
  await send('commit', { previewId: original.id, selectedIds: [] });
  const saved = structuredClone(db);
  for (const sites of [[], [fixtureSite]]) {
    inspectSubscription.mockResolvedValueOnce({
      digest: 'other',
      sites,
      issues: [{ code: 'http', status: 401 }],
    });
    const result = await send('preview', {
      subscriptionId: original.subscriptionId,
    });
    expect(result.data.preview).toMatchObject({
      issues: [{ code: 'http', status: 401 }],
    });
    expect(result.data.preview.id).toBeUndefined();
    expect(db).toEqual(saved);
  }
  expect(persistAdminConfigMutation).toHaveBeenCalledTimes(1);
});

test('late refresh cannot restore a deleted subscription', async () => {
  process.env.NEXT_PUBLIC_STORAGE_TYPE = 'redis';
  const original = (await send('preview', draft)).data.preview;
  await send('commit', { previewId: original.id, selectedIds: [] });
  const old = (
    await send('preview', { subscriptionId: original.subscriptionId })
  ).data.preview;
  const deletion = (
    await send('preview', {
      subscriptionId: original.subscriptionId,
      operation: 'delete',
    })
  ).data.preview;
  expect(
    (await send('commit', { previewId: deletion.id, selectedIds: [] })).status,
  ).toBe(200);
  expect(
    (await send('commit', { previewId: old.id, selectedIds: [] })).status,
  ).toBe(409);
  expect(db.SourcePoolConfig.subscriptions).toEqual([]);
});

test('preview registry removes expired, isolated and restarted snapshots', () => {
  let now = 0;
  const registry = createSnapshotRegistry(() => now);
  const preview = registry.put({
    actor: 'owner',
    preview: { subscriptionId: 'sub' },
  });
  expect(registry.get(preview.id, 'owner').preview).toBe(preview);
  expect(() => registry.get(preview.id, 'other')).toThrow('过期');
  expect(() => createSnapshotRegistry().get(preview.id, 'owner')).toThrow(
    '过期',
  );
  now = preview.expiresAt;
  expect(() => registry.get(preview.id, 'owner')).toThrow('过期');
});

test('legacy config accepts its data and rejects TVBox before whole-site writes', () => {
  expect(() => assertDecotvConfig('{"api_site":{}}')).not.toThrow();
  expect(() => assertDecotvConfig('{"sites":[]}')).toThrow('TVBox');
  expect(() => assertDecotvConfig('{"urls":[]}')).toThrow('TVBox');
});

test('replaying local revision 1 after a second tab saves revision 2 fails without rollback', async () => {
  const a = (await send('preview', { ...draft, name: 'A' })).data.preview;
  const sameBrowser = session;
  const one = await send('commit', { previewId: a.id, selectedIds: [] });
  expect(one.data.local.state.revision).toBe(1);
  const b = (
    await send(
      'preview',
      { ...draft, name: 'B', local: one.data.local },
      { browser: sameBrowser },
    )
  ).data.preview;
  const two = await send('commit', {
    previewId: b.id,
    selectedIds: [],
    local: one.data.local,
  });
  expect(two.data.local.state.revision).toBe(2);
  const replay = await send('commit', {
    previewId: a.id,
    selectedIds: [],
    local: two.data.local,
  });
  expect(replay).toMatchObject({ status: 409, data: { code: 'conflict' } });
  const duplicate = await send('commit', {
    previewId: b.id,
    selectedIds: [],
    local: two.data.local,
  });
  expect(duplicate.data.local).toEqual(two.data.local);
  expect(two.data.local.state.subscriptions.map((entry) => entry.name)).toEqual(
    ['A', 'B'],
  );
});

test.each(['timeout', 'format'])(
  'partial %s requires consent and preserves failed repository bindings and full snapshot',
  async (code) => {
    process.env.NEXT_PUBLIC_STORAGE_TYPE = 'redis';
    const original = (await send('preview', draft)).data.preview;
    await send('preview', {
      previewId: original.id,
      selectedIds: [id],
      query: 'fixture',
    });
    expect(
      (await send('commit', { previewId: original.id, selectedIds: [id] }))
        .status,
    ).toBe(200);
    const old = structuredClone(db.SourcePoolConfig.subscriptions[0]);
    const secondId = 'tvb_' + 'b'.repeat(64);
    inspectSubscription.mockResolvedValue({
      digest: 'partial-digest',
      sites: [
        { ...fixtureSite, id: secondId, api: 'https://cms.example/second' },
      ],
      issues: [{ code, recoverableChild: true, host: 'failed.example' }],
    });
    const partial = (
      await send('preview', {
        ...draft,
        subscriptionId: old.subscriptionId,
        removeMissing: true,
      })
    ).data.preview;
    expect(partial).toMatchObject({ partial: true, removed: [] });
    await send('preview', {
      previewId: partial.id,
      selectedIds: [secondId],
      query: 'fixture',
    });
    expect(
      (await send('commit', { previewId: partial.id, selectedIds: [secondId] }))
        .status,
    ).toBe(400);
    expect(
      (
        await send('commit', {
          previewId: partial.id,
          selectedIds: [secondId],
          acceptPartial: true,
        })
      ).status,
    ).toBe(200);
    expect(db.SourcePoolConfig.subscriptions[0]).toMatchObject({
      lastListing: expect.arrayContaining([
        old.lastListing[0],
        expect.objectContaining({ key: secondId }),
      ]),
      contentDigest: old.contentDigest,
      lastSuccessAt: old.lastSuccessAt,
      lastValidCount: old.lastValidCount,
      lastPartialAt: expect.any(String),
    });
  },
);

test.each(['unsafe', 'limit', 'timeout'])(
  'blocking %s errors never issue a partial mutation snapshot',
  async (code) => {
    inspectSubscription.mockResolvedValue({
      digest: 'partial',
      sites: [fixtureSite],
      issues: [{ code }],
    });
    const result = await send('preview', { ...draft, removeMissing: true });
    expect(result.data.preview).toMatchObject({ issues: [{ code }] });
    expect(result.data.preview.id).toBeUndefined();
    expect(persistAdminConfigMutation).not.toHaveBeenCalled();
  },
);
