/**
 * Chromium playback acceptance for the TVBox Bridge (P1B round 2).
 *
 * Isolated, local-only: a production DecoTV build with a disposable Redis,
 * scripts/fixtures/tvbox-bridge-mock.cjs (started and restarted here) and
 * scripts/fixtures/tvbox-media-fixture.py on a TEST-NET-3 address. Nothing
 * is mocked inside the browser: the page, DecoTV routes, the Bridge contract
 * and the HLS media are all real processes. The Bridge itself is a mock, so
 * results are "simulated Bridge + local real media", never third-party.
 *
 *   BRIDGE_VERIFY_ISOLATED=1 ORIGIN=http://127.0.0.1:43140 \
 *   OWNER=owner OWNER_PASSWORD=... BRIDGE_TOKEN=... BRIDGE_CONFIG_ID=... \
 *   BRIDGE_PORT=18090 MEDIA=http://203.0.113.4:8000 CHROMIUM_PATH=... \
 *   node scripts/verify-tvbox-bridge-playback.cjs [scenario...]
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require('playwright-core');

const env = process.env;
assert.equal(env.BRIDGE_VERIFY_ISOLATED, '1', 'isolated instance required');
const origin = env.ORIGIN;
assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
const media = env.MEDIA;
assert.ok(/^http:\/\/203\.0\.113\.\d+:\d+$/.test(media));
const TITLE = 'Fixture Show';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const report = [];

let mock;
async function startMock(extra = {}) {
  if (mock) {
    mock.kill();
    await new Promise((r) => mock.once('exit', r));
  }
  mock = spawn(
    process.execPath,
    [path.join(__dirname, 'fixtures/tvbox-bridge-mock.cjs')],
    {
      env: {
        PATH: env.PATH,
        PORT: env.BRIDGE_PORT,
        BRIDGE_TOKEN: env.BRIDGE_TOKEN,
        BRIDGE_CONFIG_ID: env.BRIDGE_CONFIG_ID,
        MOCK_MEDIA_BASE: media,
        ...extra,
      },
      stdio: 'ignore',
    },
  );
  for (let i = 0; i < 30; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${env.BRIDGE_PORT}/v1/health`, {
        headers: { authorization: `Bearer ${env.BRIDGE_TOKEN}` },
      });
      if (r.ok) return;
    } catch {
      // wait for mock port
    }
    await wait(100);
  }
  throw new Error('mock bridge failed to start');
}
const stopMock = async () => {
  if (!mock) return;
  mock.kill();
  await new Promise((r) => mock.once('exit', r));
  mock = undefined;
};

(async () => {
  const browser = await chromium.launch({
    executablePath: env.CHROMIUM_PATH,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const api = async (url, data, method) => {
    const response = await context.request.fetch(origin + url, {
      method: method || (data ? 'POST' : 'GET'),
      data,
      headers: { origin },
      timeout: 45000,
    });
    return { status: response.status(), body: await response.json().catch(() => null) };
  };
  const ok = async (url, data) => {
    const res = await api(url, data);
    assert.ok(res.status < 300, JSON.stringify({ url, ...res }));
    return res.body;
  };

  await startMock();
  await ok('/api/login', { username: env.OWNER, password: env.OWNER_PASSWORD });
  for (const [key, name] of [
    ['cms-ok', 'CMS 正常'],
    ['cms-broken', 'CMS 失效'],
  ])
    await api('/api/admin/source', {
      action: 'add',
      key,
      name,
      api: `${media}/cms/${key.slice(4)}/api.php`,
    });
  const cms = async (key, on) =>
    ok('/api/admin/source', { action: on ? 'enable' : 'disable', key });

  async function approve(approved, autoRecovery, enabled = true) {
    const status = await ok('/api/admin/tvbox/bridge');
    assert.ok(status.remote, JSON.stringify(status));
    const saved = await ok('/api/admin/tvbox/bridge', {
      action: 'approve',
      configId: status.remote.configId,
      expectedRevision: status.remote.revision,
      expectedIdentity: status.remote.identity,
      adminVersion: status.adminVersion,
      enabled,
      autoRecovery,
      approved,
    });
    return Object.fromEntries(saved.saved.sources.map((s) => [s.id, s.key]));
  }
  async function bridgeResult(key) {
    for (let i = 0; i < 3; i += 1) {
      const search = await ok(`/api/search?q=${encodeURIComponent(TITLE)}`);
      const hit = search.results.find((r) => r.source === key);
      if (hit) return hit;
      await wait(500);
    }
    throw new Error(`no search result for ${key}`);
  }

  async function open(source, id, name) {
    const page = await context.newPage();
    const t0 = Date.now();
    const log = { manifests: [], segments: [], resolves: [], probes: [], refused: 0, refusedUrls: [] };
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/playback/probe') {
        log.probes.push([url.searchParams.get('source'), url.searchParams.get('auto')]);
        return;
      }
      if (url.pathname === '/api/playback/resolve') {
        log.resolves.push([Date.now() - t0, url.searchParams.get('source'), url.searchParams.get('mediaRefresh'), url.searchParams.get('failedVersion')]);
        return;
      }
      const decoded = decodeURIComponent(url.href);
      if (url.pathname.endsWith('.m3u8') || url.pathname.includes('m3u8-filter')) {
        log.manifests.push([Date.now() - t0, decoded]);
      } else if (url.pathname.endsWith('.ts') || url.pathname.includes('m3u8-asset')) {
        log.segments.push([Date.now() - t0, decoded]);
      }
    });
    page.on('response', (response) => {
      if (response.status() === 403 && (response.url().includes('/signed/') || response.url().includes('m3u8-'))) {
        log.refused += 1;
        log.refusedUrls.push([Date.now() - t0, decodeURIComponent(response.url())]);
      }
    });
    await page.goto(
      `${origin}/play?${new URLSearchParams({ source, id, title: TITLE, year: '2024' })}`,
      { timeout: 60000 },
    );
    const sample = () =>
      page.evaluate(() => {
        const v = document.querySelector('video');
        const q = v?.getVideoPlaybackQuality?.();
        const epMatch = document.body.innerText.match(/第(\d+)集\s*\/\s*共\s*\d+\s*集/);
        return {
          t: v ? Number(v.currentTime.toFixed(3)) : -1,
          frames: q ? q.totalVideoFrames - q.droppedVideoFrames : 0,
          w: v?.videoWidth || 0,
          source: new URL(location.href).searchParams.get('source'),
          index: epMatch ? epMatch[1] : new URL(location.href).searchParams.get('index'),
        };
      });
    const playing = (min = 0.5, timeout = 20000) =>
      page.waitForFunction(
        (m) => {
          const v = document.querySelector('video');
          return v && v.videoWidth > 0 && !v.paused && v.currentTime > m;
        },
        min,
        { timeout },
      );
    /** Proves continuous decoding: time and decoded frames both advance, videoWidth > 0. */
    const advances = async (ms) => {
      const a = await sample();
      await wait(ms);
      const b = await sample();
      assert.ok(a.w > 0 && b.w > 0, JSON.stringify({ a, b }));
      assert.ok(b.t - a.t >= (ms / 1000) * 0.7, JSON.stringify({ a, b }));
      assert.ok(b.frames > a.frames, JSON.stringify({ a, b }));
      return { from: a.t, to: b.t, framesFrom: a.frames, framesTo: b.frames, width: b.w };
    };
    const kind = () => {
      const lastSeg = log.segments.at(-1)?.[1] || '';
      const last = lastSeg || log.manifests.at(-1)?.[1] || '';
      return last.includes('/signed/') ? 'bridge' : last.includes('/plain/') ? 'cms' : last.includes('/broken/') ? 'broken' : 'none';
    };
    const currentVersion = () => {
      const lastSeg = log.segments.at(-1)?.[1] || '';
      const last = lastSeg || log.manifests.at(-1)?.[1] || '';
      const m = last.match(/\/signed\/(v\d+)\//);
      return m ? m[1] : null;
    };
    const switchTo = async (label) => {
      await page.getByRole('button', { name: '换源', exact: true }).first().click({ timeout: 5000 });
      await page.getByText(label, { exact: true }).first().click({ timeout: 5000 });
    };
    const seekKeys = async (keys) => {
      const slider = page.getByLabel('播放进度', { exact: true });
      await slider.hover({ force: true });
      await slider.focus();
      for (const key of keys) await page.keyboard.press(key);
    };
    const seekRatio = async (ratio) => {
      const slider = page.getByLabel('播放进度', { exact: true });
      await slider.hover({ force: true });
      const box = await slider.boundingBox();
      assert.ok(box, 'slider boundingBox missing');
      const x = box.x + 6 + (box.width - 12) * Math.max(0, Math.min(1, ratio));
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.up();
    };
    return { page, log, t0, sample, playing, advances, kind, currentVersion, switchTo, seekKeys, seekRatio, name };
  }
  const toast = (page, text, timeout = 19000) =>
    page.getByText(text).first().waitFor({ timeout });
  const record = (name, data) => {
    report.push({ name, ...data });
    console.log(JSON.stringify({ name, ...data }));
  };

  const only = process.argv.slice(2);
  const run = async (name, fn) => {
    if (only.length && !only.includes(name)) return;
    const started = Date.now();
    await fn();
    console.log(`ok - ${name} (${Date.now() - started} ms)`);
  };

  // ------------------------------------------------------ manual paths
  let keys = await approve(['demo', 'broken', 'hang'], false);
  await cms('cms-ok', true);
  await cms('cms-broken', true);
  const demo = await bridgeResult(keys.demo);
  assert.equal(demo.bridge_auto, false);

  await run('start-episode-seek-resume', async () => {
    const p = await open(keys.demo, demo.id);
    await p.playing();
    const firstFrameMs = Date.now() - p.t0;
    const decode = await p.advances(10000);
    assert.equal(p.kind(), 'bridge');
    // Seek to the middle, then to zero.
    await p.seekRatio(0.55);
    await wait(1500);
    const mid = await p.sample();
    assert.ok(mid.t >= 15, JSON.stringify(mid));
    const midDecode = await p.advances(2000);
    await p.seekRatio(0.0);
    await wait(1200);
    const zero = await p.sample();
    assert.ok(zero.t < 3, JSON.stringify(zero));
    const zeroDecode = await p.advances(2000);
    // Episode switch starts the new episode from its start, not the old position.
    await p.seekRatio(0.55);
    await wait(1000);
    await p.page.getByRole('button', { name: '2', exact: true }).first().click({ timeout: 5000 });
    await p.page.waitForFunction(() => /第2集\s*\/\s*共\s*2\s*集/.test(document.body.innerText), null, { timeout: 10000 });
    await wait(2500);
    const ep2 = await p.sample();
    const ep2Decode = await p.advances(3000);
    assert.equal(ep2.index, '2', JSON.stringify(ep2));
    assert.equal(ep2.source, keys.demo, JSON.stringify(ep2));
    assert.equal(p.kind(), 'bridge');
    assert.ok(ep2.t < 6, JSON.stringify(ep2));
    // Rapid switch: 1 then 2 then 1; the last intent wins and stays on manual Bridge.
    for (const n of ['1', '2', '1'])
      await p.page.getByRole('button', { name: n, exact: true }).first().click({ timeout: 3000 });
    await p.page.waitForFunction(() => /第1集\s*\/\s*共\s*2\s*集/.test(document.body.innerText), null, { timeout: 10000 });
    await wait(3500);
    const rapid = await p.sample();
    const rapidDecode = await p.advances(2000);
    assert.equal(rapid.index, '1', JSON.stringify(rapid));
    assert.equal(rapid.source, keys.demo, JSON.stringify(rapid));
    assert.equal(p.kind(), 'bridge');
    assert.ok(rapidDecode.framesTo > rapidDecode.framesFrom, JSON.stringify(rapidDecode));
    const resolveRefs = p.log.resolves.filter(([, s]) => s === keys.demo).length;
    record('start-episode-seek-resume', {
      class: 'simulated Bridge + local real HLS',
      firstFrameMs, decode, mid, midDecode, zero, zeroDecode, ep2, ep2Decode, rapid, rapidDecode,
      bridgeResolves: resolveRefs,
    });
    // History: stable source/id/index, no short-lived media address.
    await wait(6000);
    const records = await ok('/api/playrecords');
    const entry = records[`${keys.demo}+${demo.id}`];
    assert.ok(entry, JSON.stringify(Object.keys(records)));
    assert.equal(entry.index, 1, JSON.stringify(entry));
    assert.ok(!JSON.stringify(entry).includes('exp='), 'history holds a media URL');
    await p.page.close();
    // Resume: reopening plays from the saved position, not from zero.
    const r = await open(keys.demo, demo.id);
    await r.playing(0.2);
    await wait(1500);
    const resumed = await r.sample();
    record('resume', { saved: entry.play_time, index: entry.index, resumedAt: resumed.t, index2: resumed.index });
    assert.ok(entry.play_time < 2 || resumed.t >= entry.play_time - 3, JSON.stringify({ entry, resumed }));
    await r.page.close();
  });

  await run('manual-bridge-cms-bridge', async () => {
    const p = await open(keys.demo, demo.id);
    await p.playing(8, 25000);
    const before = await p.sample();
    await p.switchTo('CMS 正常');
    await p.page.waitForFunction(() => new URL(location.href).searchParams.get('source') === 'cms-ok', null, { timeout: 15000 });
    await p.playing(before.t - 3, 15000);
    const onCms = await p.sample();
    const cmsDecode = await p.advances(3000);
    assert.equal(p.kind(), 'cms');
    await p.switchTo('Bridge 演示站');
    await p.page.waitForFunction((k) => new URL(location.href).searchParams.get('source') === k, keys.demo, { timeout: 15000 });
    await wait(2500);
    const onBridge = await p.sample();
    const bridgeDecode = await p.advances(3000);
    assert.equal(p.kind(), 'bridge');
    // Manual Bridge selection never sends the automatic flag.
    assert.ok(!p.log.probes.some(([s, auto]) => s === keys.demo && auto === '1'));
    record('manual-bridge-cms-bridge', { before, onCms, cmsDecode, onBridge, bridgeDecode });
    assert.ok(Math.abs(onCms.t - before.t) < 6 && onBridge.t >= onCms.t - 1);
    await p.page.close();
  });

  // ------------------------------------------------------ automatic paths
  const cmsBroken = (await ok(`/api/search?q=${encodeURIComponent(TITLE)}`)).results.find((r) => r.source === 'cms-broken');
  assert.ok(cmsBroken);
  const recoverFrom = async (source, id) => {
    const p = await open(source, id);
    await p.page.waitForFunction(() => /恢复预算已用尽|已恢复播放|没有可用|无法|均不可用/.test(document.body.innerText), null, { timeout: 30000 });
    const failedAt = p.log.manifests.find(([, u]) => u.includes('/broken/'))?.[0];
    return { p, failedAt };
  };

  await run('auto-off-no-bridge', async () => {
    await cms('cms-ok', false);
    const { p, failedAt } = await recoverFrom('cms-broken', cmsBroken.id);
    await wait(20000);
    const text = await p.page.evaluate(() => document.body.innerText);
    const bridgeTouched = p.log.manifests.some(([, u]) => u.includes('/signed/'));
    const bridgeAutoProbes = p.log.probes.filter(([s]) => s.startsWith('bridge_'));
    record('auto-off-no-bridge', { failedAt, bridgeTouched, bridgeAutoProbes: bridgeAutoProbes.length, terminal: /恢复预算已用尽|没有可用|无法/.test(text) });
    assert.equal(bridgeTouched, false);
    assert.equal(bridgeAutoProbes.length, 0);
    await p.page.close();
  });

  await run('auto-cms-to-bridge', async () => {
    keys = await approve(['demo'], true);
    await cms('cms-ok', false);
    const { p, failedAt } = await recoverFrom('cms-broken', cmsBroken.id);
    await toast(p.page, '已恢复播放：Bridge 演示站');
    const recoveredAt = Date.now() - p.t0;
    await p.playing(0.3);
    const decode = await p.advances(5000);
    assert.equal(p.kind(), 'bridge');
    assert.ok(p.log.probes.some(([s, auto]) => s === keys.demo && auto === '1'));
    record('auto-cms-to-bridge', { failedAt, recoveredAt, elapsedMs: recoveredAt - (failedAt || 0), decode });
    assert.ok(recoveredAt - (failedAt || 0) < 18000);
    await p.page.close();
  });

  await run('auto-bridge-to-cms', async () => {
    keys = await approve(['broken'], true);
    await cms('cms-ok', true);
    const broken = await bridgeResult(keys.broken);
    const { p, failedAt } = await recoverFrom(keys.broken, broken.id);
    await toast(p.page, '已恢复播放：CMS 正常');
    const recoveredAt = Date.now() - p.t0;
    await p.playing(0.3);
    const decode = await p.advances(5000);
    assert.equal(p.kind(), 'cms');
    record('auto-bridge-to-cms', { failedAt, recoveredAt, elapsedMs: recoveredAt - (failedAt || 0), decode });
    await p.page.close();
  });

  await run('auto-bridge-to-bridge', async () => {
    keys = await approve(['broken', 'demo'], true);
    await cms('cms-ok', false);
    const broken = await bridgeResult(keys.broken);
    const { p, failedAt } = await recoverFrom(keys.broken, broken.id);
    await toast(p.page, '已恢复播放：Bridge 演示站');
    const recoveredAt = Date.now() - p.t0;
    await p.playing(0.3);
    const decode = await p.advances(5000);
    assert.equal(p.kind(), 'bridge');
    record('auto-bridge-to-bridge', { failedAt, recoveredAt, elapsedMs: recoveredAt - (failedAt || 0), decode });
    await p.page.close();
  });

  await run('recovery-deadline', async () => {
    keys = await approve(['hang'], true);
    await cms('cms-ok', false);
    const p = await open('cms-broken', cmsBroken.id);
    await p.page.waitForFunction(() => /恢复预算已用尽|没有可用|均不可用|播放失败/.test(document.body.innerText), null, { timeout: 28000 });
    const terminalAt = Date.now() - p.t0;
    const failedAt = p.log.manifests.find(([, u]) => u.includes('/broken/'))?.[0];
    const observedElapsedMs = terminalAt - (failedAt || 0);
    const logicalBudgetMs = 18000;
    const browserOverheadMs = Math.max(0, observedElapsedMs - logicalBudgetMs);
    const terminalText = await p.page.evaluate(() => {
      const m = document.body.innerText.match(/恢复预算已用尽|没有可用[^\n]*|均不可用[^\n]*|播放失败[^\n]*/);
      return m ? m[0] : '';
    });
    record('recovery-deadline', { failedAt, terminalAt, observedElapsedMs, logicalBudgetMs, browserOverheadMs, terminalText });
    assert.ok(observedElapsedMs <= logicalBudgetMs + 1500, 'deadline exceeded');
    await p.page.close();
  });

  // ------------------------------------------------------ media lifetime
  await run('signed-expiry-refresh', async () => {
    await api('/api/playrecords', undefined, 'DELETE').catch(() => undefined);
    await startMock({ MOCK_MEDIA_TTL_S: '6', MOCK_SEGMENT_DELAY: '0.5' });
    await approve([], false);
    keys = await approve(['demo'], false);
    await cms('cms-ok', true);
    const fresh = await bridgeResult(keys.demo);
    const p = await open(keys.demo, fresh.id);
    await p.playing(0.3);
    await p.page.waitForFunction(() => document.querySelector('video')?.currentTime > 14, null, { timeout: 40000 });
    const after = await p.sample();
    const decode = await p.advances(3000);
    const refreshes = p.log.resolves.filter(([, , r]) => r === '1');
    record('signed-expiry-refresh', { refused403: p.log.refused, refreshes: refreshes.length, version: p.currentVersion(), after, decode, source: p.kind() });
    assert.ok(p.log.refused > 0, 'fixture never refused an expired address');
    assert.equal(refreshes.length, 1);
    assert.equal(p.kind(), 'bridge');
    await p.page.close();
  });

  await run('consecutive-signed-expiry', async () => {
    // Ep 1 plays A (v1, ttl=3s) -> 403 -> refreshes to B (v2, ttl=12s, segDelay=0.6s) ->
    // sustains >= 10s decoding -> B expires independently before buffer finishes ->
    // refreshes to C (v3, ttl=600s) -> sustains decoding.
    await api('/api/playrecords', undefined, 'DELETE').catch(() => undefined);
    await startMock({ MOCK_TTL_SEQUENCE: '3,12,600', MOCK_SEGMENT_DELAY: '0.6' });
    await approve([], false);
    keys = await approve(['demo'], false);
    await cms('cms-ok', false);
    const fresh = await bridgeResult(keys.demo);
    const p = await open(keys.demo, fresh.id);
    await p.playing(0.3);
    const v1 = p.currentVersion();
    // Wait for first expiry & refresh to v2
    const firstRefreshDeadline = Date.now() + 30000;
    while (Date.now() < firstRefreshDeadline) {
      if (p.currentVersion() && p.currentVersion() !== v1 && p.log.resolves.filter(([, , r]) => r === '1').length >= 1) {
        break;
      }
      await wait(300);
    }
    await p.playing(0.3, 15000);
    const v2 = p.currentVersion();
    const refusedAfterFirst = p.log.refused;
    const sustainedB = await p.advances(10000);
    // Wait up to 25s for B (ttl=22s) to expire independently and refresh to C (v3)
    const secondRefreshDeadline = Date.now() + 25000;
    while (Date.now() < secondRefreshDeadline) {
      if (p.currentVersion() && p.currentVersion() !== v2 && p.log.resolves.filter(([, , r]) => r === '1').length >= 2) {
        break;
      }
      await wait(400);
    }
    await p.playing(0.3, 15000);
    const v3Decode = await p.advances(3000);
    const refreshes = p.log.resolves.filter(([, , r]) => r === '1');
    const v3 = p.currentVersion();
    const bodyText = await p.page.evaluate(() => document.body.innerText);
    const terminalError = /恢复预算已用尽|没有可用|播放失败|无法/.test(bodyText);
    const afterSecondExpiry = await p.sample();
    const sourceKind = p.kind();
    record('consecutive-signed-expiry', {
      v1,
      v2,
      v3,
      sustainedB,
      v3Decode,
      refreshesCount: refreshes.length,
      refreshes,
      refusedAfterFirst,
      refused403Count: p.log.refused,
      sourceKind,
      terminalError,
      afterSecondExpiry,
    });
    assert.ok(refusedAfterFirst > 0 && p.log.refused > refusedAfterFirst, 'expected at least 2 independent 403 refusals');
    assert.equal(refreshes.length, 2, `expected exactly 2 refreshes (1 per independent failure), got ${refreshes.length}`);
    assert.ok(v1 && v2 && v3 && v1 !== v2 && v2 !== v3 && v1 !== v3, JSON.stringify({ v1, v2, v3 }));
    assert.ok(sustainedB.framesTo > sustainedB.framesFrom, JSON.stringify(sustainedB));
    assert.ok(v3Decode.framesTo > v3Decode.framesFrom, JSON.stringify(v3Decode));
    assert.equal(sourceKind, 'bridge');
    assert.equal(afterSecondExpiry.source, keys.demo, JSON.stringify(afterSecondExpiry));
    assert.ok(afterSecondExpiry.t >= sustainedB.to - 2, JSON.stringify({ sustainedB, afterSecondExpiry }));
    assert.equal(terminalError, false, 'unexpected terminal error after 2nd refresh');
    await p.page.close();
  });

  await run('proxy-referer-hls', async () => {
    // Verify Bridge media with Referer header routes through signed HLS proxy (/api/proxy/m3u8-filter) and decodes.
    await startMock({ MOCK_PLAY_HEADERS: JSON.stringify({ Referer: `${media}/` }) });
    await approve([], false);
    keys = await approve(['demo'], false);
    const fresh = await bridgeResult(keys.demo);
    const p = await open(keys.demo, fresh.id);
    await p.playing(0.3);
    const decode = await p.advances(5000);
    const proxiedManifests = p.log.manifests.filter(([, u]) => u.includes('/api/proxy/m3u8-filter')).length;
    const proxiedSegments = p.log.segments.filter(([, u]) => u.includes('/api/proxy/m3u8-asset')).length;
    record('proxy-referer-hls', { proxiedManifests, proxiedSegments, decode });
    assert.ok(proxiedManifests > 0 && proxiedSegments > 0, 'Referer media did not route through HLS proxy');
    await p.page.close();
  });

  await run('late-episode-answer', async () => {
    await api('/api/playrecords', undefined, 'DELETE').catch(() => undefined);
    await startMock({ MOCK_PLAY_DELAY_MS: '4000' });
    await approve([], false);
    keys = await approve(['demo'], false);
    await cms('cms-ok', true);
    const fresh = await bridgeResult(keys.demo);
    const p = await open(keys.demo, fresh.id);
    await p.playing(0.3);
    await p.page.getByRole('button', { name: '2', exact: true }).first().click({ timeout: 3000 });
    await wait(300);
    await p.page.getByRole('button', { name: '1', exact: true }).first().click({ timeout: 3000 });
    await p.playing(0.3);
    const a = await p.sample();
    await wait(6000); // the delayed ep-2 answer arrives meanwhile
    const b = await p.sample();
    const sourceKind = p.kind();
    record('late-episode-answer', { a, b, sourceKind });
    assert.ok(b.t > a.t + 3, 'late answer reset playback');
    assert.ok(b.frames > a.frames, JSON.stringify({ a, b }));
    assert.equal(b.index, '1', JSON.stringify(b));
    assert.equal(b.source, keys.demo, JSON.stringify(b));
    assert.equal(sourceKind, 'bridge');
    await p.page.close();
  });

  // ------------------------------------------------------ outages
  await run('bridge-stopped', async () => {
    await startMock();
    keys = await approve(['demo'], false);
    await cms('cms-ok', true);
    const fresh = await bridgeResult(keys.demo);
    const p = await open(keys.demo, fresh.id);
    await p.playing(1);
    await stopMock();
    const during = await p.advances(5000); // already-resolved media keeps playing
    const started = Date.now();
    const search = await ok(`/api/search?q=${encodeURIComponent(TITLE)}`);
    const searchMs = Date.now() - started;
    const cmsOk = search.results.find((r) => r.source === 'cms-ok');
    assert.ok(cmsOk);
    const c = await open('cms-ok', cmsOk.id);
    await c.playing(0.5);
    const cmsDecode = await c.advances(3000);
    record('bridge-stopped', { during, searchMs, cmsResults: search.results.filter((r) => r.source.startsWith('cms')).length, bridgeResults: search.results.filter((r) => r.source.startsWith('bridge_')).length, cmsDecode });
    await p.page.close();
    await c.page.close();
    // Offline emergency stop from the admin API.
    const status = await ok('/api/admin/tvbox/bridge');
    const stop = await api('/api/admin/tvbox/bridge', { action: 'restrict', adminVersion: status.adminVersion, enabled: false, autoRecovery: false });
    const approveOffline = await api('/api/admin/tvbox/bridge', { action: 'approve', configId: env.BRIDGE_CONFIG_ID, expectedRevision: 1, expectedIdentity: 'x'.repeat(20), adminVersion: stop.body?.adminVersion, enabled: true, approved: ['demo'] });
    record('offline-admin', { restrictStatus: stop.status, enabledAfter: stop.body?.saved?.enabled, approveOfflineStatus: approveOffline.status });
    assert.equal(stop.status, 200);
    assert.equal(stop.body.saved.enabled, false);
    assert.notEqual(approveOffline.status, 200);
    await startMock();
  });

  await run('search-timeout', async () => {
    keys = await approve(['demo'], false);
    const started = Date.now();
    const res = await ok('/api/search?q=slow');
    const ms = Date.now() - started;
    record('search-timeout', { ms, partialReason: res.partialReason });
    assert.ok(ms < 6000, `normal search waited ${ms} ms`);
    assert.equal(res.partialReason, 'bridge-timeout');
  });

  await browser.close();
  await stopMock();
  console.log(`\n${report.length} records`);
})().catch(async (error) => {
  console.error(error);
  await stopMock();
  process.exit(1);
});
