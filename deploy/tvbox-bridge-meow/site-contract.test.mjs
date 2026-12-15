import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('single-site binding with the Meow 20bd82b registry shape', async (t) => {
  const dir = mkdtempSync(tmpdir() + '/adapter-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const plugin = dir + '/plugin';
  const config = dir + '/config';
  const row = { key: 'Example', name: '示例', api: 'csp_Example' };
  const reviewed = { ...row, key: '原始键', type: 3, searchable: 1 };
  const json = JSON.stringify({ spider: plugin, sites: [reviewed] });
  writeFileSync(plugin, 'fixture');
  writeFileSync(config, json);
  Object.assign(process.env, {
    BRIDGE_TOKEN: 'temporary-test-token',
    BRIDGE_CONFIG_ID: 'test',
    BRIDGE_APPROVED_SOURCES: 'Example',
    BRIDGE_CONFIG_PATH: config,
    BRIDGE_CONFIG_SHA256: hash(json),
    BRIDGE_PLUGIN_PATH: plugin,
    BRIDGE_PLUGIN_SHA256: hash('fixture'),
    MEOW_URL: 'http://127.0.0.1:9979',
  });
  const {
    classifySite,
    reconcileSites,
    createServer,
    reconcileManaged,
    planSites,
  } = await import('./server.mjs');
  const builtIn = { key: 'Douban', api: 'csp_Douban', name: '豆瓣' };
  const manifest = [
    {
      ...reviewed,
      sourceId: 'Example',
      upstreamKey: reviewed.key,
      searchable: true,
    },
  ];
  for (const rows of [
    [row, row],
    [row, { ...row, key: 'Example#2' }],
    ...[{ type: 1 }, { api: 'csp_Other' }, { ext: 'other' }].map((patch) => [
      { ...row, ...patch },
    ]),
  ]) {
    assert.throws(
      () => reconcileManaged(rows, manifest),
      /site-contract-mismatch/,
    );
  }
  for (const patch of [
    { health: { disabled: true } },
    { health: { unsupported: true } },
    { searchable: 0 },
    { pending: true },
  ]) {
    assert.ok(
      classifySite(reconcileManaged([{ ...row, ...patch }], manifest)[0]),
    );
  }
  assert.equal(
    planSites([{ ...manifest[0], searchable: 0 }])[0].code,
    'no-search',
  );
  const [site] = reconcileSites([builtIn, row], reviewed);
  assert.equal(classifySite(site), undefined);
  assert.equal(classifySite(site, new Set()).code, 'not-approved');
  assert.equal(classifySite(reconcileSites([row])[0]).code, 'unsupported-type');
  for (const rows of [
    [],
    [row, row],
    [row, { ...row, key: 'Example#2' }],
    [{ ...row, api: 'csp_Other' }],
    [{ ...row, key: '原始键' }],
    [{ ...row, type: 1 }],
    [{ ...row, type: null }],
    [{ ...row, health: { disabled: true } }],
  ]) {
    assert.throws(
      () => reconcileSites(rows, reviewed),
      /site-contract-mismatch/,
    );
  }
  for (const name of ['推送', '直播', '网盘', '音乐']) {
    assert.ok(classifySite(reconcileSites([row], { ...reviewed, name })[0]));
    assert.ok(classifySite(reconcileSites([{ ...row, name }], reviewed)[0]));
  }
  assert.equal(
    reconcileSites([row], { ...reviewed, searchable: 0 })[0].searchable,
    0,
  );
  assert.equal(
    reconcileSites([{ ...row, searchable: 0 }], reviewed)[0].searchable,
    0,
  );

  const request = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = request;
  });
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/sites'))
      return Response.json({ sites: [builtIn, row] });
    if (url.endsWith('/api/health'))
      return Response.json({ ok: true, spiderJar: true });
    throw Error('unexpected upstream request');
  };
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const sources = () =>
    request(
      'http://127.0.0.1:' + server.address().port + '/v1/sources?configId=test',
      { headers: { authorization: 'Bearer ' + process.env.BRIDGE_TOKEN } },
    );
  assert.equal((await sources()).status, 200);
  writeFileSync(config, json + ' ');
  assert.equal((await (await sources()).json()).code, 'config-digest-mismatch');
  const multiple = JSON.stringify({
    spider: plugin,
    sites: [reviewed, reviewed],
  });
  writeFileSync(config, multiple);
  const bad = spawnSync(
    process.execPath,
    [new URL('./server.mjs', import.meta.url).pathname],
    {
      env: { ...process.env, BRIDGE_CONFIG_SHA256: hash(multiple) },
      encoding: 'utf8',
      timeout: 3000,
    },
  );
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /invalid-single-site-config/);
});
