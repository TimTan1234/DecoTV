// Managed (multi-site) mode, end to end without Docker: the real launcher
// (meow-launcher.sh) supervises a Meow stand-in that reads its config only at
// start-up, and the real adapter switches versions through the shared state
// directory. Loads no plugin and reaches no external host.
//
//   node --test deploy/tvbox-bridge-meow/managed.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const fakeMeow = fileURLToPath(
  new URL('../../scripts/fixtures/fake-meow.mjs', import.meta.url),
);
const hash = (algorithm, value) =>
  createHash(algorithm).update(value).digest('hex');
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('managed multi-site configuration: plan, apply, rollback, restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-managed-'));
  const children = new Set();
  t.after(() => {
    for (const child of children) child.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  });
  const approved = join(dir, 'approved');
  const state = join(dir, 'state');
  const data = join(dir, 'data');
  const bin = join(dir, 'bin');
  for (const path of [approved, state, data, bin]) mkdirSync(path);
  const pluginBytes = Buffer.from('PK\x03\x04reviewed-spider');
  const plugin = join(approved, 'spider.jar');
  writeFileSync(plugin, pluginBytes);
  const md5 = hash('md5', pluginBytes);
  // The existing single-site deployment (比特 / BttwooGuard), pinned.
  const legacyJson = JSON.stringify({
    spider: plugin,
    sites: [
      {
        key: '比特',
        name: '比特',
        type: 3,
        api: 'csp_BttwooGuard',
        searchable: 1,
      },
    ],
  });
  writeFileSync(join(approved, 'config.json'), legacyJson);
  // After removing the old file bind mount, /data has no config.
  const flags = (value) =>
    writeFileSync(
      join(data, 'fake-flags.json'),
      JSON.stringify({ startMs: 1200, ...value }),
    );
  flags({ missing: ['MissingGuard'], broken: 'BrokenGuard' });
  writeFileSync(
    join(bin, 'java'),
    `#!/bin/sh\nexec "${process.execPath}" "${fakeMeow}"\n`,
  );
  chmodSync(join(bin, 'java'), 0o755);

  const meowPort = await freePort();
  const launcher = spawn('sh', [join(here, 'meow-launcher.sh')], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      MEOW_DATA: data,
      BRIDGE_ACK_DIR: data,
      BRIDGE_PLUGIN_PATH: plugin,
      BRIDGE_PLUGIN_SHA256: hash('sha256', pluginBytes),
      BRIDGE_CONFIG_PATH: join(approved, 'config.json'),
      BRIDGE_CONFIG_SHA256: hash('sha256', legacyJson),
      MEOW_PORT: String(meowPort),
      JAVA_OPTS: '',
      BRIDGE_STATE_DIR: state,
      BRIDGE_LAUNCHER_POLL: '0.2',
    },
    stdio: 'ignore',
  });
  children.add(launcher);

  const token = 'managed-test-token-0123';
  const adapterPort = await freePort();
  const adapterEnv = {
    ...process.env,
    BRIDGE_TOKEN: token,
    BRIDGE_ACK_DIR: data,
    BRIDGE_CONFIG_ID: 'home',
    BRIDGE_PLUGIN_PATH: plugin,
    BRIDGE_PLUGIN_SHA256: hash('sha256', pluginBytes),
    BRIDGE_CONFIG_PATH: join(approved, 'config.json'),
    BRIDGE_CONFIG_SHA256: hash('sha256', legacyJson),
    BRIDGE_REVISION: '1',
    BRIDGE_APPROVED_SOURCES: 'BttwooGuard',
    BRIDGE_STATE_DIR: state,
    BRIDGE_APPLY_POLL_MS: '150',
    BRIDGE_APPLY_TIMEOUT_MS: '5000',
    MEOW_URL: `http://127.0.0.1:${meowPort}`,
    PORT: String(adapterPort),
  };
  let adapter;
  const startAdapter = async () => {
    adapter = spawn(process.execPath, [join(here, 'server.mjs')], {
      env: adapterEnv,
      stdio: 'ignore',
    });
    children.add(adapter);
    for (let i = 0; i < 50; i++) {
      try {
        await fetch(`http://127.0.0.1:${adapterPort}/v1/health`);
        return;
      } catch {
        await sleep(100);
      }
    }
    throw new Error('adapter did not start');
  };
  const call = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${adapterPort}/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body ? JSON.stringify({ configId: 'home', ...body }) : undefined,
    });
    return { status: response.status, data: await response.json() };
  };
  const sources = async () => {
    for (let i = 0; i < 60; i++) {
      const result = await call('/sources?configId=home');
      if (result.status === 200) return result.data;
      await sleep(150);
    }
    throw new Error('registry did not become available');
  };
  await startAdapter();

  // 1. The existing single-site deployment keeps working unchanged.
  const legacy = await sources();
  assert.equal(legacy.revision, 1);
  assert.equal(legacy.managed.active, false);
  assert.deepEqual(
    legacy.sources.map((source) => [source.sourceId, source.reasonCode]),
    [['BttwooGuard', undefined]],
  );
  assert.equal(legacy.plugin.md5, md5);

  const site = (upstreamKey, api, extra = {}) => ({
    upstreamKey,
    name: upstreamKey,
    api,
    type: 3,
    searchable: 1,
    pluginMd5: md5,
    ...extra,
  });
  const bitter = site('比特', 'csp_BttwooGuard');
  const nuomi = site('糯米', 'csp_NmyswvGuard', {
    ext: { host: 'https://a.example', b: 1 },
  });
  const missing = site('缺类', 'csp_MissingGuard');

  // 2. Plan: only reviewed-plugin, unique csp_ instances are compatible.
  const plan = await call('/config/plan', {
    sites: [
      bitter,
      nuomi,
      site('网盘', 'csp_AliPanGuard'),
      site('JS', './drpy.js'),
      site('自带', 'csp_JarGuard', { jar: 'https://x.example/a.jar' }),
      site('换插件', 'csp_OtherGuard', { pluginMd5: 'f'.repeat(32) }),
      site('无校验', 'csp_NoMd5Guard', { pluginMd5: undefined }),
      site('多实例A', 'csp_AppGet', { ext: 'https://one.example' }),
      site('多实例B', 'csp_AppGet', { ext: 'https://two.example' }),
      site('重复A', 'csp_DupGuard', { ext: 'same' }),
      site('重复B', 'csp_DupGuard', { ext: 'same' }),
      site('类型1', 'csp_TypeGuard', { type: 1 }),
    ],
  });
  assert.equal(plan.status, 200);
  assert.deepEqual(
    plan.data.sites.map((row) => [row.upstreamKey, row.status, row.code]),
    [
      ['比特', 'ok', undefined],
      ['糯米', 'ok', undefined],
      ['网盘', 'skip', 'netdisk'],
      ['JS', 'skip', 'missing-js-runtime'],
      ['自带', 'skip', 'site-jar'],
      ['换插件', 'skip', 'plugin-mismatch'],
      ['无校验', 'skip', 'plugin-unknown'],
      ['多实例A', 'skip', 'class-conflict'],
      ['多实例B', 'skip', 'class-conflict'],
      ['重复A', 'ok', undefined],
      ['重复B', 'skip', 'duplicate'],
      ['类型1', 'skip', 'unsupported-type'],
    ],
  );
  // An apply containing anything incompatible is refused outright.
  const refused = await call('/config', {
    baseRevision: 1,
    fingerprint: 'a'.repeat(64),
    sites: [bitter, site('网盘', 'csp_AliPanGuard')],
  });
  assert.equal(refused.status, 422);

  // 3. A version Meow cannot run is rolled back to the legacy configuration.
  const failed = await call('/config', {
    baseRevision: 1,
    fingerprint: 'b'.repeat(64),
    sites: [bitter, site('坏', 'csp_BrokenGuard')],
  });
  assert.equal(failed.status, 502);
  assert.equal(failed.data.code, 'apply-failed');
  assert.equal(failed.data.rolledBack, true);
  const afterRollback = await sources();
  assert.equal(afterRollback.identity, legacy.identity);
  assert.equal(readFileSync(join(state, 'launch'), 'utf8'), '');
  assert.equal(
    readFileSync(join(data, 'config.sites.json'), 'utf8'),
    legacyJson,
  );

  // 4. Several sites of one plugin register one to one; a class missing from
  //    the plugin is skipped without affecting the others.
  const applied = await call('/config', {
    baseRevision: 1,
    fingerprint: 'c'.repeat(64),
    sites: [bitter, nuomi, missing],
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.revision, 2);
  const managed = await sources();
  assert.equal(managed.revision, 2);
  assert.equal(managed.managed.active, true);
  assert.equal(managed.managed.fingerprint, 'c'.repeat(64));
  assert.notEqual(managed.identity, legacy.identity);
  assert.deepEqual(
    managed.sources.map((row) => [
      row.sourceId,
      row.upstreamKey,
      row.reasonCode,
    ]),
    [
      ['BttwooGuard', '比特', undefined],
      ['NmyswvGuard', '糯米', undefined],
      ['MissingGuard', '缺类', 'class-missing'],
    ],
  );
  const scoped = (sourceId, extra = {}) => ({
    sourceId,
    revision: managed.revision,
    identity: managed.identity,
    timeoutMs: 3000,
    ...extra,
  });
  const search = await call(
    '/search',
    scoped('NmyswvGuard', { query: '流浪地球', page: 1 }),
  );
  assert.equal(search.status, 200);
  assert.equal(search.data.items[0].title, 'NmyswvGuard 流浪地球');
  const detail = await call(
    '/detail',
    scoped('BttwooGuard', { videoId: 'BttwooGuard-1' }),
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.data.lines[0].episodes[0].episodeId, 'ep1');
  // Play reaches the plugin; the fixture's loopback media is refused as unsafe.
  const play = await call(
    '/play',
    scoped('BttwooGuard', {
      videoId: 'BttwooGuard-1',
      lineId: 'line',
      episodeId: 'ep1',
    }),
  );
  assert.equal(play.data.code, 'unsupported-media');
  assert.equal(
    (await call('/search', scoped('MissingGuard', { query: 'x' }))).status,
    403,
  );
  assert.equal(
    (
      await call('/search', {
        ...scoped('BttwooGuard', { query: 'x' }),
        identity: legacy.identity,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call('/search', {
        ...scoped('BttwooGuard', { query: 'x' }),
        revision: 1,
      })
    ).status,
    409,
  );

  // 5. A stale base revision is refused; a failing update keeps the last good version.
  assert.equal(
    (
      await call('/config', {
        baseRevision: 1,
        fingerprint: 'd'.repeat(64),
        sites: [bitter],
      })
    ).status,
    409,
  );
  const failedUpdate = await call('/config', {
    baseRevision: 2,
    fingerprint: 'e'.repeat(64),
    sites: [bitter, site('坏', 'csp_BrokenGuard')],
  });
  assert.equal(failedUpdate.data.rolledBack, true);
  const kept = await sources();
  assert.equal(kept.identity, managed.identity);
  assert.equal(kept.revision, 2);

  // 6. Restart (NAS reboot / crash between "launch" and active.json): the
  //    recorded version is selected again and the identity is unchanged.
  adapter.kill('SIGKILL');
  writeFileSync(join(state, 'launch'), 'f'.repeat(64));
  await startAdapter();
  assert.equal(
    readFileSync(join(state, 'launch'), 'utf8'),
    JSON.parse(readFileSync(join(state, 'active.json'), 'utf8')).digest,
  );
  const restarted = await sources();
  assert.equal(restarted.identity, managed.identity);
  assert.equal(restarted.revision, 2);

  const many = Array.from({ length: 8 }, (_, i) =>
    site('站' + i, 'csp_Station' + i),
  );
  const apply = (sites, revision) =>
    call('/config', {
      sites,
      baseRevision: revision,
      fingerprint: hash('sha256', JSON.stringify(sites)),
    });
  assert.equal((await apply(many, 2)).status, 200);
  const eight = await sources();
  const altered = (ext) => many.map((row, i) => (i ? { ...row, ext } : row));
  for (const ext of ['vanish', 'disabled', 'wrong']) {
    const bad = await apply(altered(ext), 3);
    assert.equal(bad.data.rolledBack, true, JSON.stringify(bad));
    assert.equal((await sources()).identity, eight.identity);
  }
  assert.equal((await apply(altered('late'), 3)).status, 200);
  assert.equal(
    (await sources()).sources.filter((s) => !s.reasonCode).length,
    8,
  );
  assert.equal((await apply([many[0]], 4)).status, 200);
  assert.equal((await sources()).sources.length, 1);
  // Every Meow start read exactly the configuration it was given.
  const starts = readFileSync(join(data, 'fake-starts.log'), 'utf8')
    .trim()
    .split('\n');
  assert.ok(
    starts.includes(
      JSON.stringify([
        'csp_BttwooGuard',
        'csp_NmyswvGuard',
        'csp_MissingGuard',
      ]),
    ),
  );
});
