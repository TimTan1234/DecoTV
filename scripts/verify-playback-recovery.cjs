const assert = require('node:assert/strict'),
  fs = require('node:fs');
const { chromium } = require('playwright-core');
const origin = 'http://127.0.0.1:43127';
// Local-only integration fixture. See docs/playback-source-acceptance-report.md.
const assets = process.env.HLS_DIR;
assert(
  assets && fs.existsSync(assets + '/index.m3u8'),
  'Set HLS_DIR to the fixture directory',
);

const sources = ['A', 'B', 'C', 'X'].map((source) => ({
  source,
  id: 'fixture',
  source_name: source,
  title: 'Fixture',
  year: '2024',
  poster: '',
  episodes: [1, 2].map(
    (i) => origin + '/fixture/' + source + i + '/index.m3u8',
  ),
  episodes_titles: ['第1集', '第2集'],
}));
const sse = (results) => ({
  contentType: 'text/event-stream',
  body: [
    { type: 'start', totalSources: results.length },
    { type: 'source_result', results },
  ]
    .map((e) => 'data: ' + JSON.stringify(e) + '\n\n')
    .join(''),
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });
  const seekModes = ['manual', 'auto', 'burst', 'zero', 'failure', 'late'];
  const modes =
    process.argv.length > 2
      ? process.argv.slice(2)
      : ['next', 'rapid', 'history', 'slow', ...seekModes];
  for (const mode of modes) {
    const interactive = seekModes.includes(mode);
    const restart = mode === 'zero' || mode === 'late';
    const page = await browser.newPage({ serviceWorkers: 'block' });
    let start = Date.now(),
      gate,
      release = new Promise((r) => (gate = r)),
      failedSegments = [],
      probe = [],
      manifests = [];
    const log = (...args) => console.log(mode, Date.now() - start, ...args);
    try {
      page.on('pageerror', (e) => log(e.message));
      page.on('response', (response) => {
        const u = new URL(response.url());
        if (
          u.pathname === '/api/playback/probe' &&
          u.searchParams.get('sample') === '1'
        )
          log(
            'probe response',
            u.searchParams.get('source'),
            response.status(),
          );
      });
      await page.addInitScript((mode) => {
        if (!['next', 'rapid', 'slow'].includes(mode))
          localStorage.setItem(
            'decotv_play_records',
            JSON.stringify({
              'A+fixture': {
                title: 'Fixture',
                year: '2024',
                index: 1,
                play_time: 12,
                total_time: 35,
                total_episodes: 2,
                save_time: Date.now(),
              },
            }),
          );
        window.events4 = [];
        window.sliderEvents = [];
        // Reproduce a delayed provider write after the real Home action.
        // Only the obsolete seek is injected, never the user's position.
        if (mode === 'late') {
          document.addEventListener(
            'playing',
            (event) => {
              const v = event.target;
              if (
                v.tagName !== 'VIDEO' ||
                !window.sliderEvents.length ||
                v.currentTime >= 1 ||
                window.replayed
              )
                return;
              window.replayed = true;
              setTimeout(() => {
                window.events4.push(['replay', v.currentTime]);
                v.currentTime = window.sliderEvents[0].before;
              }, 30);
            },
            true,
          );
        }
        document.addEventListener(
          'input',
          (e) => {
            if (e.target.getAttribute('aria-label') !== '播放进度') return;
            const v = document.querySelector('video');
            window.sliderEvents.push({
              value: Number(e.target.value),
              trusted: e.isTrusted,
              before: v.currentTime,
              seeking: v.seeking,
            });
          },
          true,
        );
        for (const name of ['playing', 'seeking', 'seeked', 'error'])
          document.addEventListener(
            name,
            (e) => {
              if (e.target.tagName === 'VIDEO')
                window.events4.push([name, e.target.currentTime]);
            },
            true,
          );
      }, mode);
      await page.route('**/*', async (r) => {
        const u = new URL(r.request().url()),
          path = u.pathname,
          q = u.searchParams;
        if (u.origin !== origin) return r.abort();
        if (path === '/api/detail') return r.fulfill({ json: sources[0] });
        if (path === '/api/search/ws') {
          if (!q.has('expand'))
            return r.fulfill(
              sse(sources.slice(0, mode === 'slow' || interactive ? 3 : 2)),
            );
          if (mode === 'slow') {
            log('expand');
            await release;
            await wait(500);
            log('X delivered');
            return r.fulfill(sse([sources[3]]));
          }
          return r.fulfill(sse([]));
        }
        if (path === '/api/playback/probe') {
          const n = q.get('source'),
            url = q.get('url'),
            sample = q.get('sample') === '1';
          if (sample) {
            log('sample', n, q.get('position'), url);
            probe.push([n, q.get('position')]);
          }
          if (mode === 'slow' && sample && ['B', 'C'].includes(n)) {
            if (probe.length >= 2) gate();
            return;
          }
          if (mode === 'rapid' && url.includes('2/index')) return;
          if (interactive && sample && n === 'C') await wait(120);
          const fail = url.includes('A2');
          return r.fulfill({
            json: {
              status: fail ? 'failed' : 'ok',
              hasError: fail,
              playable: !fail,
              playbackUrl: url,
              mediaType: 'hls',
              mediaFingerprint: n,
              durationSeconds: 35,
              quality: '360p',
              startupTimeMs: 100,
              speedKBps: 2100,
            },
          });
        }
        if (path === '/api/playback/resolve')
          return r.fulfill({
            json: { playbackUrl: q.get('url'), mediaType: 'hls' },
          });
        if (path.startsWith('/api/')) return r.fulfill({ json: {} });
        if (!path.startsWith('/fixture/')) return r.continue();
        if (!/^\/fixture\/[ABCX][12]\/index(?:\d+\.ts|\.m3u8)$/.test(path))
          return r.abort();
        const [, , n, file] = path.split('/');
        if (file.endsWith('m3u8')) {
          log('manifest', n);
          manifests.push(n);
          if (
            n === 'A1' &&
            (['history', 'slow'].includes(mode) ||
              (interactive && mode !== 'manual'))
          )
            return r.fulfill({ status: 404, body: '' });
        }
        // Hold the initial resume segment until the real range control is used.
        if (
          interactive &&
          n === 'B1' &&
          file.endsWith('.ts') &&
          parseInt(file.slice(5), 10) >= (mode === 'failure' ? 5 : 8)
        ) {
          await release;
          if (mode === 'failure') {
            failedSegments.push(file);
            log('segment 404', file);
            return r.fulfill({ status: 404, body: '' });
          }
        }
        return r.fulfill({
          contentType: file.endsWith('.ts')
            ? 'video/mp2t'
            : 'application/vnd.apple.mpegurl',
          body: fs.readFileSync(assets + '/' + file),
        });
      });
      await page.goto(
        origin + '/play?title=Fixture&year=2024&source=A&id=fixture',
        { timeout: 90000 },
      );
      const playing = () =>
        page.waitForFunction(
          () => {
            let v = document.querySelector('video');
            return (
              v &&
              v !== window.old &&
              v.videoWidth > 0 &&
              v.currentTime > 0.8 &&
              v.getVideoPlaybackQuality().totalVideoFrames > 4
            );
          },
          null,
          { timeout: 16000 },
        );
      if (interactive) {
        if (mode === 'manual') {
          await page.waitForFunction(
            () => document.querySelector('video')?.currentTime > 12.2,
          );
          await page
            .getByRole('button', { name: '换源', exact: true })
            .first()
            .click({ timeout: 5000 });
          await page
            .getByText('B', { exact: true })
            .first()
            .click({ timeout: 5000 });
        }
        await page.waitForFunction(
          () => {
            const v = document.querySelector('video');
            return (
              new URL(location.href).searchParams.get('source') === 'B' &&
              v?.seeking &&
              v.currentTime >= 11
            );
          },
          null,
          { timeout: 18000 },
        );
        const slider = page.getByLabel('播放进度', { exact: true });
        const box = await slider.boundingBox();
        assert(box);
        // The forced recovery mask intercepts pointer events. Use native
        // range keyboard actions there, and a pointer on manual switches.
        const keys = restart
          ? ['Home']
          : mode === 'burst'
            ? ['PageDown', 'PageDown', 'PageUp', 'PageDown', 'PageDown']
            : ['PageDown', 'PageDown'];
        if (mode === 'manual') {
          const x = (time) => box.x + 6 + ((box.width - 12) * time) / 35;
          const y = box.y + box.height / 2;
          await page.mouse.move(x(10), y);
          await page.mouse.down();
          await page.mouse.move(x(5), y);
          await page.mouse.up();
        } else {
          await slider.focus();
          for (const key of keys) await page.keyboard.press(key);
        }
        const inputs = await page.evaluate(() => sliderEvents);
        log('inputs', inputs);
        gate();
        assert.equal(inputs.length, mode === 'manual' ? 2 : keys.length);
        assert(inputs.every((e) => e.trusted));
        assert(inputs[0].seeking && inputs[0].before >= 11);
        const target = inputs.at(-1).value;
        assert(
          Math.abs(target - (restart ? 0 : mode === 'burst' ? 1.5 : 5)) < 0.3,
        );
        const finalSource = mode === 'failure' ? 'C' : 'B';
        if (mode !== 'manual') {
          await page
            .getByText('已恢复播放：' + finalSource)
            .waitFor({ timeout: 18000 });
          assert.equal(probe[0][1], '12');
          if (mode === 'failure') {
            assert(failedSegments.includes('index5.ts'));
            assert(
              probe.some(
                ([name, time]) =>
                  name === 'C' && Math.abs(Number(time) - target) < 1,
              ),
            );
          }
        }
        await page.waitForFunction(
          (t) => {
            const video = document.querySelector('video');
            return (
              video &&
              !video.seeking &&
              video.currentTime > t + 1 &&
              video.currentTime < t + 5
            );
          },
          target,
          { timeout: 5000 },
        );
        const snapshot = () =>
          page.evaluate(() => {
            const v = document.querySelector('video');
            const q = v.getVideoPlaybackQuality();
            return {
              source: new URL(location.href).searchParams.get('source'),
              time: v.currentTime,
              duration: v.duration,
              frames: q.totalVideoFrames - q.droppedVideoFrames,
            };
          });
        const first = await snapshot();
        await wait(500);
        const last = await snapshot();
        const diagnosis = await page
          .locator('details')
          .filter({ hasText: '播放诊断' })
          .textContent();
        log(
          'playing',
          first,
          last,
          diagnosis,
          await page.evaluate(() => events4),
        );
        assert.equal(last.source, finalSource);
        if (mode === 'late') {
          const events = await page.evaluate(() => events4);
          const replay = events.findIndex(([name]) => name === 'replay');
          const jump = events.findIndex(
            ([name, t], i) => i > replay && name === 'seeking' && t >= 11,
          );
          assert(replay >= 0 && jump > replay);
          assert(
            events
              .slice(jump + 1)
              .some(([name, t]) => name === 'seeked' && t < 1),
          );
          assert(!probe.some(([name, time]) => name === 'C' && !Number(time)));
        }
        assert(
          last.frames > first.frames &&
            last.time > first.time &&
            last.time < target + 6,
        );
        if (mode !== 'manual') assert(diagnosis.includes('confirmed'));
        const key = finalSource + '+fixture';
        // Manual switches may have already saved their first timeupdate.
        // Wait for a new write from pause before inspecting its position.
        const previous = await page.evaluate(
          (key) =>
            JSON.parse(localStorage.getItem('decotv_play_records') || '{}')[key]
              ?.save_time ?? 0,
          key,
        );
        await page.keyboard.press('k');
        await page.waitForFunction(
          ({ key, previous }) =>
            document.querySelector('video')?.paused &&
            JSON.parse(localStorage.getItem('decotv_play_records') || '{}')[key]
              ?.save_time > previous,
          { key, previous },
          { timeout: 3000 },
        );
        const record = await page.evaluate(
          (key) => JSON.parse(localStorage.getItem('decotv_play_records'))[key],
          finalSource + '+fixture',
        );
        log(
          'saved',
          record,
          await page.evaluate(() => ({
            videoDuration: document.querySelector('video').duration,
            sliderMax: document.querySelector('input[aria-label="播放进度"]')
              .max,
          })),
        );
        assert.equal(record.index, 1);
        assert.equal(record.total_time, 35);
        assert(Math.abs(record.play_time - last.time) < 1.5);
        log('PASS');
        continue;
      }
      if (mode === 'next' || mode === 'rapid') {
        await playing();
        await page.evaluate(() => {
          window.old = document.querySelector('video');
          window.old.currentTime = 12;
        });
        await page.waitForFunction(
          () => old.currentTime > 12.2 && !old.seeking,
        );
        log('old', await page.evaluate(() => old.currentTime));
        await page.keyboard.press('n');
        if (mode === 'rapid') {
          await page.waitForTimeout(120);
          await page
            .getByRole('button', { name: '1', exact: true })
            .first()
            .click({ timeout: 3000 });
        }
        await playing();
        await page.evaluate(() => {
          window.fresh = document.querySelector('video');
          for (const e of ['timeupdate', 'playing', 'ended', 'error'])
            old.dispatchEvent(new Event(e));
        });
        await wait(400);
        // A manifest can also be fetched by preloading. Check the new DOM node and playback below.
        assert(manifests.includes(mode === 'next' ? 'B2' : 'A1'));
        assert(
          await page.evaluate(
            () =>
              !old.isConnected &&
              fresh === document.querySelector('video') &&
              fresh !== old,
          ),
        );
        assert(
          (await page.locator('body').innerText()).includes(
            mode === 'next' ? '第2集 / 共 2 集' : '第1集 / 共 2 集',
          ),
        );
      } else {
        await page
          .getByText(new RegExp('已恢复播放：' + (mode === 'slow' ? 'X' : 'B')))
          .waitFor({ timeout: 24000 });
        log(
          'confirmed',
          await page
            .locator('details')
            .filter({ hasText: '播放诊断' })
            .textContent(),
        );
        if (mode === 'slow')
          assert.deepEqual(
            probe.map((p) => p[0]),
            ['B', 'C', 'X'],
          );
        if (mode === 'history') assert.deepEqual(probe[0], ['B', '12']);
      }
      const result = await page.evaluate(() => {
        const v = document.querySelector('video');
        return {
          time: v.currentTime,
          width: v.videoWidth,
          frames: v.getVideoPlaybackQuality().totalVideoFrames,
          events: events4,
          history: localStorage.getItem('decotv_play_records'),
        };
      });
      log(result);
      assert(result.frames > 0 && result.width > 0);
      assert(mode === 'history' ? result.time >= 12 : result.time < 5);
      if (mode === 'next' || mode === 'rapid') {
        assert.equal(JSON.parse(result.history)['A+fixture'].index, 1);
        assert.equal(
          result.events.filter(
            ([event, time]) => event === 'seeking' && time > 10,
          ).length,
          1,
        );
      }
      const advanced = await page.evaluate(async () => {
        const video = document.querySelector('video');
        await new Promise((resolve) => setTimeout(resolve, 500));
        return [
          video.currentTime,
          video.getVideoPlaybackQuality().totalVideoFrames,
        ];
      });
      log('advance', advanced);
      assert(advanced[0] > result.time && advanced[1] > result.frames);
      log('PASS');
    } catch (e) {
      gate();
      log(
        await page
          .evaluate(() => [events4, sliderEvents, location.href])
          .catch(() => null),
      );
      log(
        'FAIL',
        e.message,
        (await page.locator('body').innerText()).slice(0, 420),
      );
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
  await browser.close();
})();
