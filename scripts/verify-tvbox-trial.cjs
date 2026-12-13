const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
// Run only against a fresh DecoTV instance and disposable Redis database.
const origin = process.env.TVBOX_TRIAL_ORIGIN;
const fixture = process.env.TVBOX_TRIAL_FIXTURE;
const username = process.env.TVBOX_TRIAL_USERNAME;
const password = process.env.TVBOX_TRIAL_PASSWORD;
assert.equal(
  process.env.TVBOX_TRIAL_ISOLATED,
  '1',
  'An isolated test instance is required',
);
assert.ok(origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
assert.ok(fixture && /^http:\/\/203\.0\.113\.\d+:\d+\//.test(fixture));
assert.ok(username && password);
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const call = async (url, data) => {
      const response = data
        ? await context.request.post(origin + url, { data, timeout: 45000 })
        : await context.request.get(origin + url, { timeout: 45000 });
      const result = await response.json().catch(() => null);
      assert.ok(
        response.ok(),
        JSON.stringify({ status: response.status(), result, url }),
      );
      return result;
    };
    await call('/api/login', { username, password });
    await call('/api/admin/source/pool', {
      action: 'update_config',
      config: { enabled: true, subscriptions: [], observationOnly: true },
    });
    const preview = '/api/admin/tvbox/preview';
    const submit = '/api/admin/tvbox/commit';
    let config = (await call('/api/admin/config')).Config;
    if (!config) {
      const current = await call('/api/admin/config');
      config = current.config || current;
    }
    assert.ok(config.SourcePoolConfig, JSON.stringify(Object.keys(config)));
    let candidate = config.SourcePool?.find((s) => s.name === 'Local HLS CMS');
    if (!candidate) {
      const draft = (
        await call(preview, {
          name: 'Isolated fixture',
          url: fixture,
          enabled: true,
        })
      ).preview;
      assert.ok(draft.id, JSON.stringify(draft));
      const selectedIds = [draft.sites[0].id];
      const checked = (
        await call(preview, {
          previewId: draft.id,
          selectedIds,
          query: 'Fixture',
        })
      ).preview;
      assert.equal(
        checked.sites[0].stage,
        'episodes-verified',
        JSON.stringify(checked.sites[0]),
      );
      await call(submit, { previewId: draft.id, selectedIds });
      const current = await call('/api/admin/config');
      config = current.Config || current.config || current;
      candidate = config.SourcePool.find((s) => s.name === 'Local HLS CMS');
    }
    assert.ok(candidate);
    const page = await context.newPage();
    const media = [];
    const forbidden = [];
    page.on('request', (r) => {
      if (
        /\/api\/(?:playrecords|skipconfigs|favorites)/.test(r.url()) &&
        ['POST', 'PUT', 'DELETE'].includes(r.method())
      )
        forbidden.push(r.url());
    });
    page.on('response', (r) => {
      if (r.url().includes('/trial/media'))
        media.push([r.status(), r.headers()['content-type']]);
    });
    await page.goto(origin + '/admin', {
      waitUntil: 'domcontentloaded',
      timeout: 90000,
    });
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '关闭', exact: true })
      .click({ timeout: 30000 })
      .catch(() => {});
    await page
      .getByText('视频源配置', { exact: true })
      .first()
      .click({ timeout: 45000 });
    const choose = async (episode) => {
      await page.getByLabel('试播候选源').selectOption(candidate.key);
      await page.getByLabel('试播影片关键词').fill('Fixture');
      await page.getByRole('button', { name: '搜索试播影片' }).click();
      await page.getByRole('button', { name: 'Fixture', exact: true }).click();
      await page.getByRole('button', { name: episode, exact: true }).click();
    };
    await choose('Stall');
    await page.getByText(/试播失败/).waitFor({ timeout: 33000 });
    let current = await call('/api/admin/config');
    config = current.Config || current.config || current;
    assert.equal(
      config.SourcePool.find((s) => s.key === candidate.key)
        .tvboxPlaybackEvidence,
      undefined,
    );
    await choose('Episode 1');
    const video = page.locator('video');
    await video.waitFor({ timeout: 20000 });
    await page.waitForFunction(
      () => document.querySelector('video')?.currentTime > 1,
    );
    const first = await video.evaluate((v) => ({
      time: v.currentTime,
      frames: v.getVideoPlaybackQuality().totalVideoFrames,
      width: v.videoWidth,
    }));
    await page.waitForFunction((initial) => {
      const v = document.querySelector('video');
      return v && v.currentTime > initial + 0.6;
    }, first.time);
    const second = await video.evaluate((v) => ({
      time: v.currentTime,
      frames: v.getVideoPlaybackQuality().totalVideoFrames,
      width: v.videoWidth,
    }));
    assert.ok(second.frames > first.frames && second.width === 320);
    await page.getByText(/试播通过，已登记/).waitFor({ timeout: 18000 });
    current = await call('/api/admin/config');
    config = current.Config || current.config || current;
    const evidence = config.SourcePool.find(
      (s) => s.key === candidate.key,
    ).tvboxPlaybackEvidence;
    assert.ok(evidence.observedMs >= 5000 && evidence.decodedFrames > 0);
    assert.equal(evidence.episode, 0);
    assert.equal(
      config.SourceConfig.find((s) => s.key === candidate.key),
      undefined,
    );
    assert.deepEqual(forbidden, []);
    assert.ok(
      media.some(
        ([status, type]) => status === 200 && type.includes('mpegurl'),
      ),
    );
    assert.ok(media.some(([status]) => status === 422));
    console.log(
      JSON.stringify({
        first,
        second,
        served: media.length,
        observedMs: evidence.observedMs,
        decodedFrames: evidence.decodedFrames,
        historyWrites: forbidden.length,
      }),
    );
    for (let i = 0; i < 2; i++) {
      const run = await call('/api/admin/source/pool', { action: 'run' });
      console.log(
        'health',
        i + 1,
        run.summary?.probed,
        run.summary?.probedValid,
      );
    }
    current = await call('/api/admin/config');
    config = current.Config || current.config || current;
    const nowCandidate = config.SourcePool.find((s) => s.key === candidate.key);
    assert.ok(
      nowCandidate.consecutiveValid >= 2,
      JSON.stringify({
        heartbeat: nowCandidate.lastHeartbeatStatus,
        count: nowCandidate.consecutiveValid,
        message: nowCandidate.lastHeartbeatMessage,
      }),
    );
    await call('/api/admin/source/pool', {
      action: 'promote',
      key: candidate.key,
    });
    current = await call('/api/admin/config');
    config = current.Config || current.config || current;
    assert.ok(
      config.SourceConfig.find((s) => s.key === candidate.key && !s.disabled),
    );
    assert.equal(
      config.SourcePool.find((s) => s.key === candidate.key),
      undefined,
    );
    console.log(
      'Isolated Redis: actual trial evidence, two health checks and normal explicit promotion passed',
    );
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
