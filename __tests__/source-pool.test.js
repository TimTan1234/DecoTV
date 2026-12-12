/**
 * @jest-environment node
 */
/* global describe, expect, it */

const bs58 = require('bs58').default || require('bs58');

const {
  applySubscriptionSync,
  fillFromPool,
  isAcceptableSite,
  isSourcePoolRunDue,
  parseSubscriptionSites,
  pickProbeTargets,
  promoteCandidate,
  runSourcePool,
  swapWithPool,
} = require('../src/lib/source-pool');
const { isPrivateAddress, isPublicHttpUrl } = require('../src/lib/url-guard');
const { normalizeSourcePoolConfig } = require('../src/lib/source-heartbeat');

const site = (key, extra = {}) => ({
  key,
  name: `Site ${key}`,
  api: `https://${key}.example.com/api.php/provide/vod`,
  ...extra,
});

// Swap fixtures now include explicit media evidence and the required stability history.
const evidence = (at = Date.now()) => ({
  playbackStatus: 'passed',
  lastPlaybackAt: new Date(at).toISOString(),
  playbackHistory: Array.from({ length: 5 }, () => ({
    at: new Date(at).toISOString(),
    passed: true,
  })),
});

const formalSource = (key, speed, extra = {}) => ({
  key,
  name: `F ${key}`,
  ...evidence(),
  api: `https://formal-${key}.example.com/api.php/provide/vod`,
  from: 'custom',
  disabled: false,
  lastHeartbeatStatus: 'valid',
  lastHeartbeatSpeedMbps: speed,
  ...extra,
});

const candidate = (key, speed, extra = {}) => ({
  key,
  name: `C ${key}`,
  ...evidence(),
  api: `https://cand-${key}.example.com/api.php/provide/vod`,
  from: 'custom',
  disabled: false,
  origin: 'sub',
  lastHeartbeatStatus: 'valid',
  lastHeartbeatSpeedMbps: speed,
  lastHeartbeatLatencyMs: 100,
  consecutiveValid: 3,
  ...extra,
});

describe('subscription parsing', () => {
  const content = JSON.stringify({
    api_site: {
      a: { name: 'A', api: 'https://a.example.com/vod', detail: 'https://a' },
      b: { name: 'B', api: 'https://b.example.com/vod', is_adult: true },
      bad: { name: 'no api' },
    },
  });

  it('parses JSON', async () => {
    const sites = await parseSubscriptionSites(content);
    expect(sites.map((s) => s.key)).toEqual(['a', 'b']);
    expect(sites[0].detail).toBe('https://a');
  });

  it('parses base58 text (with trailing newline)', async () => {
    const encoded = bs58.encode(Buffer.from(content, 'utf8'));
    const sites = await parseSubscriptionSites(`${encoded}\n`);
    expect(sites.map((s) => s.key)).toEqual(['a', 'b']);
  });

  it('rejects garbage', async () => {
    await expect(parseSubscriptionSites('not json 0OIl')).rejects.toThrow();
    for (const content of [
      '{}',
      '{"api_site":[]}',
      '{"api_site":{}}',
      '{"api_site":{"bad":{}}}',
    ]) {
      await expect(parseSubscriptionSites(content)).rejects.toThrow();
    }
  });
});

describe('filters', () => {
  it('drops adult, non-http and private-network sources', () => {
    expect(isAcceptableSite(site('ok'))).toBe(true);
    expect(isAcceptableSite(site('x', { is_adult: true }))).toBe(false);
    expect(isAcceptableSite(site('x', { is_adult: '1' }))).toBe(false);
    expect(isAcceptableSite(site('x', { name: '某某福利资源' }))).toBe(false);
    // 订阅里没有 is_adult 标记、只靠名称标注的成人源
    for (const name of [
      '🔞色猫资源',
      '🔞-黄AVZY',
      '🎬黄色资源啊啊',
      '🔞souav资源',
    ]) {
      expect([name, isAcceptableSite(site('x', { name }))]).toEqual([
        name,
        false,
      ]);
    }
    expect(isAcceptableSite(site('x', { api: 'ftp://a.example.com/x' }))).toBe(
      false,
    );
    for (const api of [
      'http://localhost/api',
      'http://foo.localhost/api',
      'http://127.0.0.1/api',
      'http://127.1/api',
      'http://2130706433/api',
      'http://10.0.0.5/api',
      'http://172.16.3.4/api',
      'http://192.168.1.1/api',
      'http://169.254.169.254/latest',
      'http://0.0.0.0/api',
      'http://100.64.0.1/api',
      'http://[::1]/api',
      'http://[::ffff:127.0.0.1]/api',
      'http://[fe80::1]/api',
      'http://[fd00::1]/api',
      'http://printer.local/api',
    ]) {
      expect([api, isPublicHttpUrl(api)]).toEqual([api, false]);
    }
    expect(isPublicHttpUrl('https://8.8.8.8/api')).toBe(true);
    expect(isPrivateAddress('172.32.0.1')).toBe(false);
  });

  it('merges normalized APIs and retains same-key alternate endpoints across subscriptions', () => {
    const formal = [
      {
        key: 'same_key',
        name: 'F',
        api: 'https://f1.example.com/vod',
        from: 'custom',
      },
      {
        key: 'f2',
        name: 'F2',
        api: 'https://F2.example.com/vod/',
        from: 'custom',
      },
    ];
    const fetched = [
      {
        name: 'sub1',
        sites: [
          site('new1'),
          site('same_key'),
          { key: 'dup_api', name: 'x', api: 'http://f2.example.com/vod' },
          site('local', { api: 'http://localhost/x' }),
          site('adult', { is_adult: true }),
        ],
      },
      {
        name: 'sub2',
        sites: [
          site('new1'), // 同 key：sub1 胜出
          { key: 'other_key', name: 'y', api: site('new1').api }, // 同 api
          site('new2'),
        ],
      },
    ];
    const result = applySubscriptionSync([], formal, fetched, ['sub1', 'sub2']);
    expect(result.pool.map((c) => [c.key, c.origin])).toEqual([
      ['new1', 'sub1'],
      ['new2', 'sub2'],
      [expect.stringMatching(/^same_key__ep_/), 'sub1'],
    ]);
    // T04 now retains alternate addresses instead of silently dropping same-key entries.
    expect(result.added).toBe(3);
  });

  it('updates name/detail, retains a first missing entry, keeps demoted and failed-subscription candidates', () => {
    const pool = [
      candidate('keep', 1, { origin: 'sub1', name: 'old' }),
      candidate('gone', 1, { origin: 'sub1' }),
      candidate('demoted', 1, { origin: 'demoted' }),
      candidate('failed_sub', 1, { origin: 'sub2' }),
      candidate('orphan', 1, { origin: 'deleted_sub' }),
      candidate('now_formal', 1, { origin: 'sub1' }),
    ];
    const formal = [{ ...formalSource('now_formal', 1), api: pool[5].api }];
    const result = applySubscriptionSync(
      pool,
      formal,
      [
        {
          name: 'sub1',
          sites: [
            { ...site('keep'), name: 'renamed', detail: 'https://d' },
            site('now_formal'),
          ],
        },
      ],
      ['sub1', 'sub2'],
    );
    // T04 preserves ambiguous legacy origins and same-key formal alternates; allocation order is fair.
    expect(result.pool.map((c) => c.key).sort()).toEqual([
      'demoted',
      'failed_sub',
      'gone',
      'keep',
      expect.stringMatching(/^now_formal__ep_/),
      'orphan',
    ]);
    expect(result.pool.find((c) => c.key === 'keep')).toMatchObject({
      name: 'renamed',
      detail: 'https://d',
    });
    expect(result.removed).toBe(2);
    expect(result.pool.find((c) => c.key === 'gone').missingSyncCount).toBe(1);
    const repeated = applySubscriptionSync(
      result.pool,
      formal,
      [{ name: 'sub1', sites: [site('keep'), site('now_formal')] }],
      ['sub1', 'sub2'],
    );
    expect(repeated.pool.some((c) => c.key === 'gone')).toBe(false);
  });

  it('resets evidence when a subscription changes a candidate address', () => {
    const pool = [
      candidate('a', 12, {
        api: 'https://old.example.com/api',
        heartbeatFailCount: 5,
      }),
    ];
    const result = applySubscriptionSync(
      pool,
      [],
      [{ name: 'sub', sites: [site('a')] }],
      ['sub'],
    );
    expect(result.pool[0].api).toBe(site('a').api);
    expect(result.pool[0].consecutiveValid).toBeUndefined();
    expect(result.pool[0].heartbeatFailCount).toBeUndefined();
  });

  it('caps the pool at 200', () => {
    const sites = Array.from({ length: 250 }, (_, i) => site(`s${i}`));
    const result = applySubscriptionSync([], [], [{ name: 's', sites }], ['s']);
    expect(result.pool).toHaveLength(200);
  });
});

describe('fill', () => {
  it('only picks candidates valid twice in a row, up to the target', () => {
    const formal = [formalSource('f1', 5), formalSource('f2', 5)];
    const pool = [
      candidate('fast_but_once', 50, { consecutiveValid: 1 }),
      candidate('a', 9),
      candidate('b', 7),
      candidate('c', 3),
      candidate('dead', 99, { lastHeartbeatStatus: 'invalid' }),
      candidate('private', 99, { api: 'http://10.0.0.1/api' }),
    ];
    const result = fillFromPool(formal, pool, 4);
    expect(result.promoted.map((p) => p.key)).toEqual(['a', 'b']);
    expect(result.formal.map((s) => s.key)).toEqual(['f1', 'f2', 'a', 'b']);
    expect(result.formal[2]).toMatchObject({
      addedByPool: true,
      disabled: false,
    });
    expect(result.formal[2].origin).toBeUndefined();
    expect(result.formal[2].consecutiveValid).toBeUndefined();
    expect(result.pool.map((c) => c.key)).toEqual([
      'fast_but_once',
      'c',
      'dead',
      'private',
    ]);
  });

  it('does nothing when enough active sources', () => {
    const formal = [formalSource('f1', 5), formalSource('f2', 5)];
    const result = fillFromPool(formal, [candidate('a', 9)], 2);
    expect(result.promoted).toEqual([]);
    expect(result.formal).toBe(formal);
  });
});

describe('swap', () => {
  it('needs both 1.3x and 1 Mbps margin', () => {
    const formal = [formalSource('f1', 0.4), formalSource('f2', 10)];
    // 0.9 Mbps 比 0.4 快 2 倍以上但绝对差不到 1
    expect(swapWithPool(formal, [candidate('c', 0.9)]).swapped).toEqual([]);
    // 12 Mbps 比 10 Mbps 快不到 1.3 倍
    expect(
      swapWithPool([formalSource('f', 10)], [candidate('c', 12)]).swapped,
    ).toEqual([]);
    // 14 Mbps 是 1.4 倍，过了 1.3 倍门槛（旧的 1.5 倍门槛下不会换）
    expect(
      swapWithPool([formalSource('f', 10)], [candidate('c', 14)]).swapped,
    ).toHaveLength(1);
    const ok = swapWithPool([formalSource('f', 10)], [candidate('c', 15)]);
    expect(ok.swapped).toHaveLength(1);
    expect(ok.swapped[0]).toMatchObject({
      out: { key: 'f', speedMbps: 10 },
      in: { key: 'c', speedMbps: 15 },
    });
  });

  it('compares by peak speed when it is recent (smaller of peak and last)', () => {
    const now = Date.parse('2026-01-10T12:00:00.000Z');
    const peak = (mbps, daysAgo) => ({
      lastPeakSpeedMbps: mbps,
      lastPeakAt: new Date(now - daysAgo * 86400000).toISOString(),
    });
    // 白天测 10 Mbps，晚高峰只有 4：按 4 算，候选 6 (1.5 倍) 就能换
    const slowAtPeak = formalSource('f', 10, peak(4, 1));
    const swapped = swapWithPool(
      [slowAtPeak],
      [candidate('c', 6, evidence(now))],
      new Set(),
      now,
    );
    expect(swapped.swapped).toHaveLength(1);
    expect(swapped.swapped[0].out.speedMbps).toBe(4);
    // 高峰测速超过 3 天就不再参与：按 10 算，候选 6 更慢，不换
    const stale = swapWithPool(
      [formalSource('f', 10, peak(4, 4))],
      [candidate('c', 6, evidence(now))],
      new Set(),
      now,
    );
    expect(stale.swapped).toEqual([]);
    // 候选也按较小值算：候选日常 20、高峰 8，对 10 Mbps 的源不够换
    const candidatePeak = swapWithPool(
      [formalSource('f', 10)],
      [candidate('c', 20, peak(8, 1))],
      new Set(),
      now,
    );
    expect(candidatePeak.swapped).toEqual([]);
  });

  it('moves the demoted source into the pool with origin demoted and full fields', () => {
    const weak = formalSource('weak', 2, {
      is_adult: false,
      disable_ad_filter: true,
    });
    const result = swapWithPool(
      [weak, formalSource('strong', 20)],
      [candidate('c', 10)],
    );
    expect(result.formal.map((s) => s.key)).toEqual(['c', 'strong']);
    expect(result.formal[0].addedByPool).toBe(true);
    const demoted = result.pool.find((c) => c.key === 'weak');
    expect(demoted).toMatchObject({
      origin: 'demoted',
      api: weak.api,
      disable_ad_filter: true,
      lastHeartbeatSpeedMbps: 2,
    });
    expect(result.pool.find((c) => c.key === 'c')).toBeUndefined();
    // 刚换下来的不能立刻换回去
    expect(isNaN(demoted.consecutiveValid)).toBe(false);
    expect(demoted.consecutiveValid).toBeLessThan(2);
  });

  it('swaps at most 2 per run', () => {
    const formal = [
      formalSource('w1', 1),
      formalSource('w2', 2),
      formalSource('w3', 3),
    ];
    const pool = [
      candidate('c1', 30),
      candidate('c2', 29),
      candidate('c3', 28),
    ];
    const result = swapWithPool(formal, pool);
    expect(result.swapped).toHaveLength(2);
    expect(result.swapped.map((s) => s.out.key)).toEqual(['w1', 'w2']);
    expect(result.formal.map((s) => s.key)).toEqual(['c1', 'c2', 'w3']);
  });

  it('never swaps out pinned, disabled, heartbeat-disabled, config-file or unmeasured sources', () => {
    const formal = [
      formalSource('pinned', 0.5, { pinned: true }),
      formalSource('manual_off', 0.5, { disabled: true }),
      formalSource('hb_off', 0.5, {
        disabled: true,
        disabledByHeartbeat: true,
      }),
      formalSource('from_config', 0.5, { from: 'config' }),
      formalSource('invalid', 0.5, { lastHeartbeatStatus: 'invalid' }),
      formalSource('unmeasured', undefined),
    ];
    const result = swapWithPool(formal, [candidate('c', 50)]);
    expect(result.swapped).toEqual([]);
    expect(result.formal).toEqual(formal);
  });

  it('ignores candidates that are not usable', () => {
    const result = swapWithPool(
      [formalSource('f', 1)],
      [
        candidate('once', 50, { consecutiveValid: 1 }),
        candidate('nospeed', undefined),
        candidate('private', 50, { api: 'http://192.168.0.2/x' }),
      ],
    );
    expect(result.swapped).toEqual([]);
  });
});

describe('probe targets and manual actions', () => {
  it('probes never-checked then oldest first, capped', () => {
    const pool = [
      candidate('new_old', 1, { lastHeartbeatAt: '2026-01-02T00:00:00.000Z' }),
      candidate('oldest', 1, { lastHeartbeatAt: '2026-01-01T00:00:00.000Z' }),
      candidate('never', 1, { lastHeartbeatAt: undefined }),
    ];
    expect(pickProbeTargets(pool, 2).map((c) => c.key)).toEqual([
      'never',
      'oldest',
    ]);
  });

  it('promotes a candidate manually but refuses duplicates', () => {
    const config = {
      SourceConfig: [formalSource('f', 5)],
      SourcePool: [candidate('c', 5), candidate('dup', 5, { key: 'f' })],
    };
    expect(promoteCandidate(config, 'c')).toEqual({ ok: true });
    expect(config.SourceConfig.map((s) => s.key)).toEqual(['f', 'c']);
    expect(config.SourcePool.map((c) => c.key)).toEqual(['f']);
    expect(promoteCandidate(config, 'f').ok).toBe(false);
  });

  it('normalizes pool config with two default subscriptions', () => {
    const cfg = normalizeSourcePoolConfig(undefined);
    expect(cfg.enabled).toBe(true);
    expect(cfg.syncIntervalHours).toBe(24);
    expect(cfg.subscriptions.map((s) => [s.name, s.enabled])).toEqual([
      ['hafrey1 jin18', true],
      ['DaLongZhuaZi sub', true],
    ]);
    const custom = normalizeSourcePoolConfig({
      targetActive: 0,
      syncIntervalHours: 99999,
      subscriptions: [
        { name: '', url: 'https://x.example.com/a.txt', enabled: false },
        { name: 'bad', url: 'file:///etc/passwd', enabled: true },
      ],
    });
    expect(custom.targetActive).toBe(cfg.targetActive);
    expect(custom.syncIntervalHours).toBe(720);
    expect(custom.subscriptions).toEqual([
      {
        subscriptionId: expect.any(String),
        revision: 1,
        priority: 0,
        name: 'x.example.com',
        url: 'https://x.example.com/a.txt',
        enabled: false,
      },
    ]);
  });

  it('is due by heartbeat interval and respects enabled', () => {
    const base = {
      SourceHeartbeatConfig: { enabled: true, intervalMinutes: 60 },
      SourcePoolConfig: { lastRunAt: '2026-01-01T00:00:00.000Z' },
    };
    expect(
      isSourcePoolRunDue(base, Date.parse('2026-01-01T00:30:00.000Z')),
    ).toBe(false);
    expect(
      isSourcePoolRunDue(base, Date.parse('2026-01-01T01:00:00.000Z')),
    ).toBe(true);
    expect(
      isSourcePoolRunDue(
        { ...base, SourcePoolConfig: { enabled: false } },
        Date.parse('2026-01-05T00:00:00.000Z'),
      ),
    ).toBe(false);
  });
});

describe('runSourcePool', () => {
  const subContent = JSON.stringify({
    api_site: {
      n1: site('n1'),
      n2: site('n2'),
      evil: site('evil', { api: 'http://169.254.169.254/x' }),
    },
  });
  const fetchFn = async () => ({
    ok: true,
    status: 200,
    text: async () => subContent,
  });
  const okProbe = (speeds) => async (source) => ({
    key: source.key,
    name: source.name,
    valid: true,
    playbackStatus: 'passed',
    status: 'valid',
    message: 'ok',
    latencyMs: 100,
    speedMbps: speeds[source.key] ?? 5,
  });

  const makeConfig = (over = {}) => ({
    SiteConfig: { SiteName: 'x' },
    SourceHeartbeatConfig: {
      enabled: true,
      intervalMinutes: 60,
      timeoutMs: 5000,
    },
    SourcePoolConfig: {
      enabled: true,
      subscriptions: [
        { name: 'sub', url: 'https://sub.example.com/a.txt', enabled: true },
      ],
      targetActive: 2,
      syncIntervalHours: 24,
    },
    SourceConfig: [
      formalSource('f1', 1, evidence(Date.parse('2026-01-01T00:00:00Z'))),
    ],
    SourcePool: [],
    ...over,
  });

  it('syncs, probes, and needs two consecutive valid probes before filling', async () => {
    const config = makeConfig();
    const probed = [];
    const probeFn = async (source, t) => {
      probed.push(source.key);
      return okProbe({})(source, t);
    };
    const opts = {
      probeFn,
      fetchFn,
      now: new Date('2026-01-01T00:00:00.000Z'),
    };

    const first = await runSourcePool(config, opts);
    expect(first.summary).toMatchObject({
      synced: true,
      syncAdded: 2,
      probed: 2,
      probedValid: 2,
    });
    expect(probed.sort()).toEqual(['n1', 'n2']); // evil 在同步时就被过滤
    expect(first.summary.promoted).toEqual([]);
    expect(config.SourcePool.map((c) => c.consecutiveValid)).toEqual([1, 1]);
    expect(config.SourcePoolConfig.lastSyncAt).toBe('2026-01-01T00:00:00.000Z');

    // 第二轮未到同步间隔，不再同步；连续有效 2 次后补源 1 个（active 1 -> 目标 2）
    const second = await runSourcePool(config, {
      ...opts,
      now: new Date('2026-01-01T01:00:00.000Z'),
    });
    expect(second.summary.synced).toBe(false);
    expect(second.summary.promoted).toHaveLength(1);
    expect(config.SourceConfig).toHaveLength(2);
    expect(config.SourceConfig[1].addedByPool).toBe(true);
    expect(config.SourcePool).toHaveLength(1);
    expect(config.SourcePoolConfig.lastRunAt).toBe('2026-01-01T01:00:00.000Z');
    expect(config.SourcePoolConfig.lastSummary).toBe(second.summary);
  });

  it('refuses to probe a candidate whose api turned private', async () => {
    const config = makeConfig({
      SourcePool: [
        candidate('sneaky', 5, {
          api: 'http://10.1.1.1/api',
          origin: 'demoted',
        }),
      ],
    });
    const probed = [];
    const result = await runSourcePool(config, {
      probeFn: async (s) => {
        probed.push(s.key);
        return okProbe({})(s);
      },
      fetchFn,
      syncOnly: false,
      now: new Date('2026-01-01T00:00:00.000Z'),
      forceSync: false,
    });
    expect(probed).not.toContain('sneaky');
    expect(
      result.config.SourcePool.find((c) => c.key === 'sneaky'),
    ).toMatchObject({
      lastHeartbeatStatus: 'invalid',
      consecutiveValid: 0,
    });
  });

  it('a subscription fetch failure keeps the pool and retries sync next time', async () => {
    const config = makeConfig({ SourcePool: [candidate('keep', 5)] });
    config.SourcePoolConfig.subscriptions[0].name = 'sub';
    const result = await runSourcePool(config, {
      probeFn: okProbe({}),
      fetchFn: async () => ({ ok: false, status: 503, text: async () => '' }),
      syncOnly: true,
      forceSync: true,
    });
    expect(result.summary.syncErrors).toEqual(['sub: HTTP 503']);
    expect(config.SourcePool.map((c) => c.key)).toEqual(['keep']);
    expect(config.SourcePoolConfig.lastSyncAt).toBeUndefined();
  });

  it('protects the previous pool when a successful response is severely truncated', async () => {
    const config = makeConfig({ SourcePool: [candidate('keep', 5)] });
    config.SourcePoolConfig.subscriptions[0].lastValidCount = 100;
    const result = await runSourcePool(config, {
      fetchFn,
      syncOnly: true,
      forceSync: true,
      now: new Date('2026-01-01T00:00:00Z'),
    });
    expect(config.SourcePool.map((c) => c.key)).toEqual(['keep']);
    expect(result.summary.syncErrors).toEqual(['sub: 订阅条目数异常下降']);
    expect(config.SourcePoolConfig.subscriptions[0]).toMatchObject({
      lastValidCount: 100,
      failureCount: 1,
    });
    expect(config.SourcePoolConfig.lastSyncAt).toBeUndefined();
  });

  it('fetches concurrently with a limit and merges in subscription order', async () => {
    const config = makeConfig();
    config.SourcePoolConfig.subscriptions = Array.from(
      { length: 6 },
      (_, i) => ({
        name: `s${i}`,
        url: `https://s${i}.example.com/list`,
        enabled: true,
      }),
    );
    let active = 0;
    let max = 0;
    const fetch = async (url) => {
      active++;
      max = Math.max(max, active);
      await new Promise((resolve) =>
        setTimeout(resolve, url.includes('s0.') ? 10 : 1),
      );
      active--;
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            api_site: { same: { api: 'https://same.example.com/api' } },
          }),
      };
    };
    await runSourcePool(config, {
      fetchFn: fetch,
      syncOnly: true,
      forceSync: true,
    });
    expect(max).toBe(3);
    expect(config.SourcePool[0].origin).toBe('s0');
  });

  it('does not prune during sync-only runs', async () => {
    const config = makeConfig({
      SourcePool: [
        candidate('keep', 5, { origin: 'demoted', heartbeatFailCount: 6 }),
      ],
    });
    const result = await runSourcePool(config, {
      fetchFn,
      syncOnly: true,
      forceSync: true,
    });
    expect(result.summary.prunedKeys).toEqual([]);
    expect(config.SourcePool.some((c) => c.key === 'keep')).toBe(true);
  });

  it('rotates skipped probes fairly without changing health counters', async () => {
    const seen = [];
    const config = makeConfig({
      SourcePoolConfig: {
        ...makeConfig().SourcePoolConfig,
        lastSyncAt: '2026-01-01T00:00:00Z',
        targetActive: 1,
      },
      SourcePool: Array.from({ length: 100 }, (_, i) =>
        candidate(`c${i}`, 1, {
          origin: 'demoted',
          lastHeartbeatStatus: 'invalid',
          consecutiveValid: 0,
          heartbeatFailCount: 1,
        }),
      ),
    });
    for (let round = 0; round < 4; round++) {
      await runSourcePool(config, {
        now: new Date(Date.parse('2026-01-01T00:00:00Z') + round * 600000),
        probeFn: async (source) => {
          seen.push(source.key);
          return {
            key: source.key,
            name: source.name,
            valid: false,
            status: 'invalid',
            message: 'busy',
            skipped: true,
          };
        },
      });
    }
    expect(new Set(seen.slice(0, 120)).size).toBe(100);
    expect(
      config.SourcePool.every(
        (c) =>
          seen.filter((key) => key === c.key).length >= 2 &&
          c.heartbeatFailCount === 1,
      ),
    ).toBe(true);
  });

  it('discards probe results when the candidate address changed during the run', async () => {
    const snapshot = makeConfig({
      SourcePool: [candidate('c1', 5, { origin: 'demoted' })],
    });
    const latest = makeConfig({
      SourcePool: [
        candidate('c1', 5, {
          origin: 'demoted',
          api: 'https://new.example.com/api',
          consecutiveValid: 0,
        }),
      ],
    });
    await runSourcePool(snapshot, {
      probeFn: okProbe({}),
      fetchFn,
      getLatestConfig: (() => {
        let reads = 0;
        return async () => (reads++ === 0 ? snapshot : latest);
      })(),
    });
    expect(latest.SourcePool.find((c) => c.key === 'c1').consecutiveValid).toBe(
      0,
    );
  });

  it('discards subscription responses after the subscription URL changes', async () => {
    const snapshot = makeConfig();
    const latest = makeConfig();
    latest.SourcePoolConfig.subscriptions[0].url =
      'https://new.example.com/list';
    await runSourcePool(snapshot, {
      fetchFn,
      syncOnly: true,
      forceSync: true,
      getLatestConfig: (() => {
        let reads = 0;
        return async () => (reads++ === 0 ? snapshot : latest);
      })(),
    });
    expect(latest.SourcePool).toEqual([]);
    expect(latest.SourcePoolConfig.lastSyncAt).toBeUndefined();
  });

  it('a peak run records peak speed on candidates', async () => {
    const now = new Date('2026-01-01T12:30:00.000Z');
    const config = makeConfig({
      SourceConfig: [formalSource('f1', 30), formalSource('f2', 30)],
      SourcePool: [candidate('c1', 20, { origin: 'demoted' })],
    });
    await runSourcePool(config, {
      probeFn: okProbe({ c1: 9 }),
      fetchFn,
      now,
      peak: true,
    });
    const c1 = config.SourcePool.find((c) => c.key === 'c1');
    expect(c1.lastPeakSpeedMbps).toBe(9);
    expect(c1.lastPeakAt).toBe(now.toISOString());
  });

  it('swaps a slow formal source for a clearly faster candidate in a run', async () => {
    const config = makeConfig({
      SourceConfig: [
        formalSource('slow', 2, evidence(Date.parse('2026-01-01T00:00:00Z'))),
        formalSource('ok', 30),
        formalSource('ok2', 30),
      ],
      SourcePool: [
        candidate('fast', 20, {
          origin: 'demoted',
          ...evidence(Date.parse('2026-01-01T00:00:00Z')),
        }),
      ],
    });
    const result = await runSourcePool(config, {
      probeFn: okProbe({ fast: 20 }),
      fetchFn,
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(result.summary.swapped).toHaveLength(1);
    expect(result.summary.swapped[0].out.key).toBe('slow');
    expect(config.SourcePool.find((c) => c.key === 'slow').origin).toBe(
      'demoted',
    );
  });

  it('writes into the latest config without overwriting edits made during the run', async () => {
    const snapshot = makeConfig({
      SourcePool: [candidate('c1', 5, { origin: 'demoted' })],
    });
    const latest = makeConfig({
      SourcePoolConfig: {
        ...makeConfig().SourcePoolConfig,
        targetActive: 1,
      },
      SiteConfig: { SiteName: 'edited' },
      SourceConfig: [formalSource('f1', 1, { name: 'renamed', pinned: true })],
      SourcePool: [
        candidate('c1', 5, { origin: 'demoted' }),
        candidate('added_meanwhile', 5, { origin: 'demoted' }),
      ],
    });
    const result = await runSourcePool(snapshot, {
      probeFn: okProbe({}),
      fetchFn,
      now: new Date('2026-01-01T00:00:00.000Z'),
      getLatestConfig: (() => {
        let reads = 0;
        return async () => (reads++ === 0 ? snapshot : latest);
      })(),
    });
    expect(result.config).toBe(latest);
    expect(latest.SiteConfig.SiteName).toBe('edited');
    expect(latest.SourceConfig[0]).toMatchObject({
      name: 'renamed',
      pinned: true,
    });
    expect(
      latest.SourcePool.find((c) => c.key === 'c1').lastHeartbeatStatus,
    ).toBe('valid');
    expect(
      latest.SourcePool.find((c) => c.key === 'added_meanwhile'),
    ).toBeDefined();
    expect(snapshot.SourcePool[0].lastHeartbeatAt).toBeUndefined();
  });

  it('prunes candidates (demoted too) after 6 consecutive failures and lists them in the summary', async () => {
    const config = makeConfig({
      SourcePoolConfig: {
        ...makeConfig().SourcePoolConfig,
        targetActive: 1,
        lastSyncAt: '2026-01-01T00:00:00.000Z',
      },
      SourcePool: [
        candidate('dies', 5, { origin: 'sub', heartbeatFailCount: 5 }),
        candidate('dies_demoted', 5, {
          origin: 'demoted',
          heartbeatFailCount: 5,
        }),
        candidate('flaky', 5, { origin: 'sub', heartbeatFailCount: 4 }),
        candidate('recovers', 5, { origin: 'sub', heartbeatFailCount: 5 }),
      ],
    });
    const probeFn = async (source) => ({
      key: source.key,
      name: source.name,
      valid: source.key === 'recovers',
      status: source.key === 'recovers' ? 'valid' : 'invalid',
      message: 'x',
    });
    const result = await runSourcePool(config, {
      probeFn,
      fetchFn,
      syncOnly: false,
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(result.summary.prunedKeys.sort()).toEqual(['dies', 'dies_demoted']);
    expect(
      config.SourcePool.filter((c) =>
        ['flaky', 'recovers'].includes(c.key),
      ).map((c) => [c.key, c.heartbeatFailCount]),
    ).toEqual([
      ['flaky', 5],
      ['recovers', 0],
    ]);
  });
});

it('高速标清不能挤掉高清，带宽够用的高清可以替换标清', () => {
  expect(
    swapWithPool(
      [formalSource('hd', 7, { lastHeartbeatHeight: 1080 })],
      [candidate('sd', 100, { lastHeartbeatHeight: 480 })],
    ).swapped,
  ).toHaveLength(0);
  expect(
    swapWithPool(
      [formalSource('sd', 100, { lastHeartbeatHeight: 480 })],
      [candidate('hd', 7, { lastHeartbeatHeight: 720 })],
    ).formal[0].key,
  ).toBe('hd');
});
