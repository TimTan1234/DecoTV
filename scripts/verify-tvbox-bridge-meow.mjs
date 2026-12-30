#!/usr/bin/env node
// Black-box checks for deploy/tvbox-bridge-meow/server.mjs against a fake
// Meow backend on 127.0.0.1. Loads no plugin and reaches no external host.
//
//   node scripts/verify-tvbox-bridge-meow.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const adapter = fileURLToPath(
  new URL('../deploy/tvbox-bridge-meow/server.mjs', import.meta.url),
);
const TOKEN = 'verify-token-0123456789';
const tempDir = mkdtempSync(join(tmpdir(), 'tvbox-meow-verify-'));
const pluginFile = join(tempDir, 'spider.jar');
writeFileSync(pluginFile, Buffer.from('PK\x03\x04dummy-reviewed-spider-jar'));
const PLUGIN = createHash('sha256')
  .update(Buffer.from('PK\x03\x04dummy-reviewed-spider-jar'))
  .digest('hex');

// ------------------------------------------------------------- fake Meow
const meow = { aborted: 0, active: 0 };
const sites = [
  { key: 'Good', name: '点播', type: 3, api: 'csp_GoodGuard', searchable: 1 },
  { key: 'NoSearch', name: '禁搜', type: 3, api: 'csp_NoSearch', searchable: 0 },
  { key: 'Pan', name: '某盘', type: 3, api: 'csp_AliPan', searchable: 1 },
  { key: 'Js', name: '虎牙js', type: 3, api: './huya.js', searchable: 1 },
  { key: 'Push', name: '推送', type: 3, api: 'csp_Push', searchable: 1 },
  { key: 'Unlisted', name: '未批准', type: 3, api: 'csp_Other', searchable: 1 },
];
let playAnswer = {};
let lastSniffHeaders = null;
const media = http.createServer((req, res) => {
  lastSniffHeaders = req.headers;
  if (req.url.startsWith('/noext')) {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('#EXTM3U\n#EXT-X-ENDLIST\n');
  }
  if (req.url.startsWith('/redir-private')) {
    res.writeHead(302, { location: 'http://127.0.0.1:9/secret.m3u8' });
    return res.end();
  }
  if (req.url.startsWith('/redir-loop')) {
    res.writeHead(302, { location: '/redir-loop' });
    return res.end();
  }
  if (req.url.startsWith('/redir-ok')) {
    res.writeHead(302, { location: '/noext/after' });
    return res.end();
  }
  if (req.url.startsWith('/html')) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<html>fixture-only</html>');
  }
  if (req.url.startsWith('/blocked')) {
    // An error page can carry a misleading video Content-Type.
    res.writeHead(403, { 'content-type': 'video/mp4' });
    return res.end('fixture-only');
  }
  if (req.url.startsWith('/throttle')) return res.writeHead(429).end();
  if (req.url.startsWith('/slow-sniff')) return;
  res.writeHead(404).end();
});
const fake = http.createServer(async (req, res) => {
  const send = (body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  if (req.url === '/api/health')
    return send({ ok: true, spiderJar: true, version: '1.5.11' });
  if (req.url === '/api/sites') return send({ sites });
  if (req.url.endsWith('/search')) {
    if (body.wd === 'huge') {
      // 3 MiB stream: the adapter must cancel at 2 MiB.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"list":[');
      const chunk = `{"vod_id":"x","vod_name":"${'y'.repeat(64 * 1024)}"},`;
      for (let i = 0; i < 48 && !res.destroyed; i += 1) res.write(chunk);
      return res.end('{}]}');
    }
    if (body.wd === 'slow') {
      meow.active += 1;
      res.on('close', () => {
        meow.active -= 1;
        if (!res.writableEnded) meow.aborted += 1;
      });
      return; // never answers
    }
    return send({
      list: Array.from({ length: 80 }, (_, i) => ({
        vod_id: `v${i}`,
        vod_name: `${body.wd} ${i}`,
      })),
    });
  }
  if (req.url.endsWith('/detail'))
    return send({
      list: [
        {
          vod_play_from: Array.from({ length: 30 }, (_, i) => `L${i}`).join('$$$'),
          vod_play_url: Array.from({ length: 30 }, () =>
            Array.from({ length: 2500 }, (_, j) => `第${j}集$ep${j}`).join('#'),
          ).join('$$$'),
        },
      ],
    });
  if (req.url.endsWith('/play')) return send(playAnswer);
  res.writeHead(404).end();
});

const listen = (server, host = '127.0.0.1') =>
  new Promise((resolve) =>
    server.listen(0, host, () => resolve(server.address().port)),
  );
const meowPort = await listen(fake);
// The media sniff needs a non-private address the adapter accepts; the
// TEST-NET-3 bridge address of the local fixture network is used.
const MEDIA_HOST = process.env.MEOW_VERIFY_MEDIA_HOST || '203.0.113.1';
const mediaPort = await listen(media, MEDIA_HOST);

function start(env) {
  const child = spawn(process.execPath, [adapter], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  return { child, exited, output: () => output };
}
const baseEnv = {
  BRIDGE_TOKEN: TOKEN,
  BRIDGE_CONFIG_ID: 'verify',
  BRIDGE_PLUGIN_SHA256: PLUGIN,
  BRIDGE_PLUGIN_PATH: pluginFile,
  BRIDGE_REVISION: '3',
  MEOW_URL: `http://127.0.0.1:${meowPort}`,
};

const results = [];
const check = async (name, fn) => {
  await fn();
  results.push(name);
  console.log(`ok - ${name}`);
};

// 16. Missing service authentication / identity configuration or plugin digest mismatch: refuse to start.
await check('refuses to start without BRIDGE_TOKEN, BRIDGE_CONFIG_ID, BRIDGE_PLUGIN_SHA256, BRIDGE_PLUGIN_PATH or on digest mismatch', async () => {
  for (const drop of ['BRIDGE_TOKEN', 'BRIDGE_CONFIG_ID', 'BRIDGE_PLUGIN_SHA256', 'BRIDGE_PLUGIN_PATH']) {
    const env = { ...baseEnv, PORT: '0' };
    delete env[drop];
    const run = start(env);
    assert.equal(await run.exited, 1, drop);
    assert.match(run.output(), new RegExp(drop));
  }
  const weak = start({ ...baseEnv, BRIDGE_TOKEN: 'short', PORT: '0' });
  assert.equal(await weak.exited, 1);
  const wrongDigest = start({ ...baseEnv, BRIDGE_PLUGIN_SHA256: 'b'.repeat(64), PORT: '0' });
  assert.equal(await wrongDigest.exited, 1);
  assert.match(wrongDigest.output(), /plugin-digest-mismatch/);
});

async function boot(extra) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const run = start({ ...baseEnv, PORT: String(port), ...extra });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i += 1) {
    try {
      await fetch(`${base}/v1/health`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const call = async (path, body, { token = TOKEN, signal, raw } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: body !== undefined || raw ? 'POST' : 'GET',
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };
  return { run, call };
}

// 17. Empty approved list: nothing executes, listing shows why.
await check('empty approved list lists sites as not approved and refuses every execution', async () => {
  const { run, call } = await boot({ BRIDGE_APPROVED_SOURCES: '' });
  try {
    const reg = await call('/v1/sources?configId=verify');
    assert.equal(reg.status, 200);
    const good = reg.data.sources.find((s) => s.sourceId === 'Good');
    assert.equal(good.reasonCode, 'not-approved');
    for (const stage of ['search', 'detail', 'play']) {
      const res = await call(`/v1/${stage}`, {
        configId: 'verify',
        revision: 3,
        identity: reg.data.identity,
        sourceId: 'Good',
        query: 'q',
        videoId: 'v',
        lineId: 'l',
        episodeId: 'e',
      });
      assert.deepEqual([stage, res.status, res.data.code], [stage, 403, 'source-not-approved']);
    }
  } finally {
    run.child.kill();
  }
});

const { run, call } = await boot({
  BRIDGE_APPROVED_SOURCES: 'Good,NoSearch,Pan,Js,Push',
});
try {
  const reg = (await call('/v1/sources?configId=verify')).data;
  const scope = (sourceId = 'Good') => ({
    configId: 'verify',
    revision: 3,
    identity: reg.identity,
    sourceId,
  });

  await check('rejects a wrong token (401) and the registry carries a verifiable identity', async () => {
    assert.equal((await call('/v1/sources?configId=verify', undefined, { token: 'x'.repeat(22) })).status, 401);
    assert.match(reg.identity, /^sha256:[\da-f]{64}$/);
    assert.equal(reg.revision, 3);
  });

  // 18 + classification by definition, not only by name.
  await check('classifies by definition: no-search, netdisk, JS runtime, push; approval does not override', async () => {
    const reason = (id) => reg.sources.find((s) => s.sourceId === id).reasonCode;
    assert.equal(reason('NoSearch'), 'no-search');
    assert.equal(reason('Pan'), 'netdisk');
    assert.equal(reason('Js'), 'missing-js-runtime');
    assert.equal(reason('Push'), 'push');
    assert.equal(reason('Unlisted'), 'not-approved');
    assert.equal(reg.sources.find((s) => s.sourceId === 'Good').unavailableReason, undefined);
    assert.equal((await call('/v1/search', { ...scope('NoSearch'), query: 'q' })).data.code, 'search-disabled');
    for (const id of ['Pan', 'Js', 'Push', 'Unlisted'])
      assert.equal((await call('/v1/detail', { ...scope(id), videoId: 'v' })).status, 403, id);
  });

  await check('identity and revision are enforced on every call (409)', async () => {
    assert.equal((await call('/v1/search', { ...scope(), identity: 'sha256:' + 'b'.repeat(64), query: 'q' })).data.code, 'identity-mismatch');
    assert.equal((await call('/v1/search', { ...scope(), revision: 1, query: 'q' })).data.code, 'revision-mismatch');
  });

  await check('caps search items (50), lines (20) and episodes (2000)', async () => {
    const search = await call('/v1/search', { ...scope(), query: 'q' });
    assert.equal(search.data.items.length, 50);
    const detail = await call('/v1/detail', { ...scope(), videoId: 'v1' });
    assert.equal(detail.data.lines.length, 20);
    assert.equal(detail.data.lines[0].episodes.length, 2000);
    assert.equal(detail.data.video.title, 'q 1'); // backfilled from search
  });

  // 21. Oversized upstream body.
  await check('cancels an oversized Meow response at 2 MiB (502 upstream-too-large)', async () => {
    const res = await call('/v1/search', { ...scope(), query: 'huge' });
    assert.deepEqual([res.status, res.data.code], [502, 'upstream-too-large']);
  });

  await check('rejects a request body over 16 KiB (413)', async () => {
    const res = await call('/v1/search', undefined, {
      raw: JSON.stringify({ ...scope(), query: 'x'.repeat(20 * 1024) }),
    }).catch(() => ({ status: 413 }));
    assert.equal(res.status, 413);
  });

  await check('client cancellation propagates to Meow; concurrency is bounded (4 active + 16 queued, then 429)', async () => {
    const controllers = Array.from({ length: 21 }, () => new AbortController());
    const pending = controllers.map((c) =>
      call('/v1/search', { ...scope(), query: 'slow', timeoutMs: 15000 }, { signal: c.signal }).catch((e) => e),
    );
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(meow.active, 4);
    const over = await call('/v1/search', { ...scope(), query: 'slow' });
    assert.deepEqual([over.status, over.data.code], [429, 'overloaded']);
    controllers.forEach((c) => c.abort());
    await Promise.all(pending);
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(meow.aborted >= 4, `aborted ${meow.aborted}`);
    assert.equal(meow.active, 0);
  });

  await check('server timeout budget answers 504 before the caller deadline', async () => {
    const started = Date.now();
    const res = await call('/v1/search', { ...scope(), query: 'slow', timeoutMs: 1200 });
    assert.deepEqual([res.status, res.data.code], [504, 'timeout']);
    assert.ok(Date.now() - started < 3000);
  });

  // 22. Header handling.
  await check('play: credentials, parse=1, jx=1, non-direct and local addresses are structured refusals', async () => {
    const play = (answer) => {
      playAnswer = answer;
      return call('/v1/play', { ...scope(), videoId: 'v', lineId: 'l', episodeId: 'e' });
    };
    const url = 'https://cdn.example/a.m3u8';
    assert.equal((await play({ url, header: { Cookie: 'a=b' } })).data.code, 'unsupported-headers');
    assert.equal((await play({ url, header: '{"Authorization":"x"}' })).data.code, 'unsupported-headers');
    assert.equal((await play({ url, header: '{bad' })).data.code, 'unsupported-headers');
    assert.equal((await play({ url, parse: 1 })).data.code, 'unsupported-media');
    assert.equal((await play({ url, jx: '1' })).data.code, 'unsupported-media');
    assert.equal((await play({ url: 'magnet:?xt=urn:btih:x' })).data.code, 'unsupported-media');
    assert.equal((await play({ url: 'http://192.168.1.2/a.m3u8' })).data.code, 'unsupported-media');
    const ok = await play({
      url,
      header: JSON.stringify({ Referer: 'https://ref.example/', 'User-Agent': 'okhttp/3' }),
    });
    assert.equal(ok.status, 200);
    // Forwarded, not silently dropped: DecoTV decides (and refuses okhttp UA).
    assert.deepEqual(ok.data.headers, { Referer: 'https://ref.example/', 'User-Agent': 'okhttp/3' });
    assert.equal(ok.data.type, 'hls');
  });

  await check('extensionless HLS is sniffed with safe headers; private redirects, redirect loops and unknown types are refused', async () => {
    const play = () =>
      call('/v1/play', { ...scope(), videoId: 'v', lineId: 'l', episodeId: 'e' });
    lastSniffHeaders = null;
    playAnswer = {
      url: `http://${MEDIA_HOST}:${mediaPort}/noext/stream`,
      header: { Referer: 'https://ref.example/', 'X-Secret': 'do-not-send' },
    };
    const res = await play();
    assert.deepEqual([res.status, res.data.type], [200, 'hls']);
    assert.equal(lastSniffHeaders?.['x-secret'], undefined);
    assert.equal(lastSniffHeaders?.referer, 'https://ref.example/');
    playAnswer = { url: `http://${MEDIA_HOST}:${mediaPort}/redir-ok` };
    assert.deepEqual([(await play()).status, (await play()).data.type], [200, 'hls']);
    playAnswer = { url: `http://${MEDIA_HOST}:${mediaPort}/redir-private` };
    assert.equal((await play()).data.code, 'unsupported-media');
    playAnswer = { url: `http://${MEDIA_HOST}:${mediaPort}/redir-loop` };
    assert.equal((await play()).data.code, 'unsupported-media');
    playAnswer = { url: `http://${MEDIA_HOST}:${mediaPort}/missing` };
    assert.equal((await play()).data.code, 'unsupported-media');
  });

  await check('refusals keep the v1 code with a specific safe reason and no private fields', async () => {
    const url = `http://${MEDIA_HOST}:${mediaPort}`;
    for (const [answer, reason] of [
      [{ url, parse: 1 }, 'parser-required'],
      [{ url, jx: '1' }, 'parser-required'],
      [{ url: '  ' }, 'empty-url'],
      [{ url: url + '/' + 'x'.repeat(9000) }, 'url-too-long'],
      [{ url: 'http://127.0.0.1/test' }, 'address-rejected'],
      [{ url: url + '/redir-private' }, 'redirect-rejected'],
      [{ url: url + '/redir-loop' }, 'redirect-limit'],
      [{ url: url + '/blocked' }, 'probe-denied'],
      [{ url: url + '/missing' }, 'probe-missing'],
      [{ url: url + '/throttle' }, 'probe-rate-limited'],
      [{ url: url + '/html' }, 'unknown-format'],
      [{ url: url + '/slow-sniff' }, 'probe-timeout'],
    ]) {
      playAnswer = answer;
      const res = await call('/v1/play', {
        ...scope(), videoId: 'v', lineId: 'l', episodeId: 'e', timeoutMs: 5500,
      });
      assert.deepEqual([res.status, res.data], [422, {
        code: 'unsupported-media', stage: 'play', retryable: false,
        requestId: res.data.requestId, reason,
      }]);
    }
  });

  await check('logs carry no token, plugin parameters or media addresses', async () => {
    const log = run.output();
    assert.ok(!log.includes(TOKEN));
    assert.ok(!log.includes('cdn.example'));
    assert.ok(!log.includes('ref.example'));
  });
} finally {
  run.child.kill();
  fake.close();
  media.close();
  rmSync(tempDir, { recursive: true, force: true });
}
console.log(`\n${results.length} checks passed`);
process.exit(0);
