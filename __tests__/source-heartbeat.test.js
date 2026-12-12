/* global describe, expect, it */

const {
  buildHeartbeatUrl,
  countActiveValidSources,
  DEFAULT_PRESET_VIDEO_SOURCES,
  extractFirstM3u8UrlFromVodList,
  getEffectiveSpeedMbps,
  getPeakSessionDate,
  isHeartbeatDue,
  isPeakProbeDue,
  isWithinPeakHours,
  normalizePeakHoursConfig,
  normalizeSourceHeartbeatConfig,
  rankSourcesByQuality,
  runSourceHeartbeat,
  selectTopQualitySources,
} = require('../src/lib/source-heartbeat');

describe('source-heartbeat', () => {
  it('ships 8 preset Apple CMS V10 video sources', () => {
    expect(DEFAULT_PRESET_VIDEO_SOURCES).toHaveLength(8);
    expect(DEFAULT_PRESET_VIDEO_SOURCES.map((s) => s.key)).toEqual([
      'iqiyizyapi.com',
      'dbzy.tv',
      'ffzyapi.com',
      '360zy.com',
      'ikunzy.com',
      'jszyapi.com',
      'moduzy.net',
      'wwzy.tv',
    ]);
  });

  it('builds heartbeat URL with ac=videolist&pg=1', () => {
    expect(
      buildHeartbeatUrl('https://api.ffzyapi.com/api.php/provide/vod'),
    ).toBe('https://api.ffzyapi.com/api.php/provide/vod?ac=videolist&pg=1');
  });

  it('checks heartbeat schedule due state', () => {
    const cfg = normalizeSourceHeartbeatConfig({
      enabled: true,
      intervalMinutes: 60,
      lastRunAt: '2026-01-01T00:00:00.000Z',
    });
    expect(isHeartbeatDue(cfg, Date.parse('2026-01-01T00:30:00.000Z'))).toBe(
      false,
    );
    expect(isHeartbeatDue(cfg, Date.parse('2026-01-01T01:00:00.000Z'))).toBe(
      true,
    );
    expect(
      isHeartbeatDue(
        { ...cfg, enabled: false },
        Date.parse('2026-01-02T00:00:00.000Z'),
      ),
    ).toBe(false);
  });

  it('auto-disables invalid sources, auto-recovers heartbeat-disabled sources, preserves manual disables, and triggers low-source warning', async () => {
    const config = {
      SourceHeartbeatConfig: {
        enabled: true,
        intervalMinutes: 60,
        minValidSources: 3,
        timeoutMs: 5000,
      },
      SourceConfig: [
        {
          key: 'alive',
          name: 'Alive',
          api: 'https://alive.example/api.php/provide/vod',
          from: 'custom',
          disabled: false,
        },
        {
          key: 'dead',
          name: 'Dead',
          api: 'https://dead.example/api.php/provide/vod',
          from: 'custom',
          disabled: false,
          // 上一轮已失败一次，本轮再失败才禁用
          heartbeatFailCount: 1,
        },
        {
          key: 'recovered',
          name: 'Recovered',
          api: 'https://recovered.example/api.php/provide/vod',
          from: 'custom',
          disabled: true,
          disabledByHeartbeat: true,
        },
        {
          key: 'manual_off',
          name: 'ManualOff',
          api: 'https://manual.example/api.php/provide/vod',
          from: 'custom',
          disabled: true,
        },
      ],
    };

    const probeFn = async (source) => {
      if (source.key === 'dead') {
        return {
          key: source.key,
          name: source.name,
          valid: false,
          status: 'invalid',
          message: 'HTTP 503',
        };
      }
      return {
        key: source.key,
        name: source.name,
        valid: true,
        playbackStatus: 'passed',
        status: 'valid',
        message: '正常',
      };
    };

    const result = await runSourceHeartbeat(config, {
      probeFn,
      now: new Date('2026-01-01T02:00:00.000Z'),
    });

    const byKey = Object.fromEntries(
      result.config.SourceConfig.map((s) => [s.key, s]),
    );

    expect(byKey.alive.disabled).toBe(false);
    expect(byKey.dead.disabled).toBe(true);
    expect(byKey.dead.disabledByHeartbeat).toBe(true);
    expect(byKey.dead.heartbeatFailCount).toBe(2);
    expect(byKey.recovered.heartbeatFailCount).toBe(0);
    expect(byKey.recovered.disabled).toBe(false);
    expect(byKey.recovered.disabledByHeartbeat).toBe(false);
    // 手动禁用的源不被心跳自动重新启用
    expect(byKey.manual_off.disabled).toBe(true);
    expect(byKey.manual_off.lastHeartbeatAt).toBeUndefined();

    // 当前启用数 = 2 (alive + recovered) < 3 => 触发低源警告
    expect(result.activeValidCount).toBe(2);
    expect(result.lowSourceWarning).toBe(true);
    expect(result.summary.disabledKeys).toEqual(['dead']);
    expect(result.summary.enabledKeys).toEqual(['recovered']);
    expect(result.config.SourceHeartbeatConfig.lastRunAt).toBe(
      '2026-01-01T02:00:00.000Z',
    );
  });

  it('ranks sources by heartbeat status and latency and caps top quality sources to 10', () => {
    const sources = Array.from({ length: 14 }, (_, i) => ({
      key: `s${i + 1}`,
      disabled: i === 13,
      lastHeartbeatStatus: i < 11 ? 'valid' : i === 11 ? undefined : 'invalid',
      lastHeartbeatLatencyMs: i < 11 ? (12 - i) * 50 : undefined,
    }));

    const ranked = rankSourcesByQuality(sources);
    expect(ranked[0].key).toBe('s11'); // 50ms fastest valid
    expect(ranked[10].key).toBe('s1'); // 600ms slowest valid
    expect(ranked[11].key).toBe('s12'); // unknown after valid

    const top10 = selectTopQualitySources(sources, 10);
    expect(top10).toHaveLength(10);
    expect(top10.map((s) => s.key)).toEqual([
      's11',
      's10',
      's9',
      's8',
      's7',
      's6',
      's5',
      's4',
      's3',
      's2',
    ]);
  });

  it('extracts first m3u8 URL from vod list and prioritizes higher CDN speed', () => {
    expect(
      extractFirstM3u8UrlFromVodList([
        {
          vod_play_url:
            'HD$https://v.example.com/a/index.m3u8#BD$https://v.example.com/b.m3u8',
        },
      ]),
    ).toBe('https://v.example.com/a/index.m3u8');

    const ranked = rankSourcesByQuality([
      {
        key: 'fast_api_slow_cdn',
        lastHeartbeatStatus: 'valid',
        lastHeartbeatLatencyMs: 100,
        lastHeartbeatSpeedMbps: 2.0,
      },
      {
        key: 'slower_api_fast_cdn',
        lastHeartbeatStatus: 'valid',
        lastHeartbeatLatencyMs: 400,
        lastHeartbeatSpeedMbps: 8.5,
      },
    ]);
    expect(ranked.map((s) => s.key)).toEqual([
      'slower_api_fast_cdn',
      'fast_api_slow_cdn',
    ]);
  });

  const failingProbe = async (source) => ({
    key: source.key,
    name: source.name,
    valid: source.key !== 'flaky',
    status: source.key !== 'flaky' ? 'valid' : 'invalid',
    message: source.key !== 'flaky' ? '正常' : '请求超时',
  });

  it('needs consecutive failures before disabling and resets the count on success', async () => {
    const config = {
      SourceHeartbeatConfig: { enabled: true, minValidSources: 1 },
      SourceConfig: [
        {
          key: 'flaky',
          name: 'Flaky',
          api: 'https://f.example/api',
          from: 'custom',
          disabled: false,
        },
      ],
    };

    await runSourceHeartbeat(config, { probeFn: failingProbe });
    expect(config.SourceConfig[0].disabled).toBe(false);
    expect(config.SourceConfig[0].heartbeatFailCount).toBe(1);
    // 失败一次：仍启用，但不计入有效源，提前触发告警
    expect(countActiveValidSources(config.SourceConfig)).toBe(0);

    const okProbe = async (source) => ({
      key: source.key,
      name: source.name,
      valid: true,
      status: 'valid',
      message: '正常',
    });
    await runSourceHeartbeat(config, { probeFn: okProbe });
    expect(config.SourceConfig[0].heartbeatFailCount).toBe(0);

    await runSourceHeartbeat(config, { probeFn: failingProbe });
    expect(config.SourceConfig[0].disabled).toBe(false);
    const second = await runSourceHeartbeat(config, { probeFn: failingProbe });
    expect(config.SourceConfig[0].disabled).toBe(true);
    expect(second.summary.disabledKeys).toEqual(['flaky']);
  });

  it('requires recent playback evidence when counting valid sources', () => {
    expect(
      countActiveValidSources([
        { disabled: false },
        { disabled: false, lastHeartbeatStatus: 'valid' },
        { disabled: false, lastHeartbeatStatus: 'invalid' },
        { disabled: true, lastHeartbeatStatus: 'valid' },
      ]),
    ).toBe(0);
  });

  it('writes results into the latest config without overwriting edits made during the run', async () => {
    const snapshot = {
      SourceHeartbeatConfig: { enabled: true, minValidSources: 1 },
      SourceConfig: [
        {
          key: 'a',
          name: 'A',
          api: 'https://a.example/api',
          from: 'custom',
          disabled: false,
        },
        {
          key: 'flaky',
          name: 'Flaky',
          api: 'https://f.example/api',
          from: 'custom',
          disabled: false,
          heartbeatFailCount: 1,
        },
        {
          key: 'gone',
          name: 'Gone',
          api: 'https://g.example/api',
          from: 'custom',
          disabled: false,
        },
      ],
    };
    // 检测期间管理员：改了 a 的名字、手动禁用了 flaky、删除了 gone、新增了 new
    const latest = {
      SiteConfig: { SiteName: 'edited' },
      SourceHeartbeatConfig: { enabled: true, minValidSources: 1 },
      SourceConfig: [
        {
          key: 'a',
          name: 'A renamed',
          api: 'https://a.example/api',
          from: 'custom',
          disabled: false,
        },
        {
          key: 'flaky',
          name: 'Flaky',
          api: 'https://f.example/api',
          from: 'custom',
          disabled: true,
        },
        {
          key: 'new',
          name: 'New',
          api: 'https://n.example/api',
          from: 'custom',
          disabled: false,
        },
      ],
    };

    const result = await runSourceHeartbeat(snapshot, {
      probeFn: failingProbe,
      getLatestConfig: async () => latest,
    });

    expect(result.config).toBe(latest);
    const byKey = Object.fromEntries(
      latest.SourceConfig.map((s) => [s.key, s]),
    );
    expect(latest.SiteConfig.SiteName).toBe('edited');
    expect(byKey.a.name).toBe('A renamed');
    expect(byKey.a.lastHeartbeatStatus).toBe('valid');
    // 手动禁用的不被心跳改写
    expect(byKey.flaky.disabledByHeartbeat).toBeUndefined();
    expect(byKey.flaky.lastHeartbeatStatus).toBeUndefined();
    expect(byKey.new.lastHeartbeatStatus).toBeUndefined();
    expect(byKey.gone).toBeUndefined();
    expect(snapshot.SourceConfig[0].lastHeartbeatStatus).toBeUndefined();
  });
});

describe('peak hours', () => {
  const kl = (extra = {}) => ({
    enabled: true,
    timezone: 'Asia/Kuala_Lumpur',
    startHour: 20,
    endHour: 23,
    ...extra,
  });

  it('defaults to 20-23 Asia/Kuala_Lumpur and normalizes bad input', () => {
    expect(normalizeSourceHeartbeatConfig().peakHours).toEqual(kl());
    expect(normalizePeakHoursConfig({ timezone: 'Not/AZone' }).timezone).toBe(
      'Asia/Kuala_Lumpur',
    );
    // 起止相同或超出 0-23 都回到默认
    expect(normalizePeakHoursConfig({ startHour: 5, endHour: 5 })).toEqual(
      kl(),
    );
    expect(normalizePeakHoursConfig({ startHour: -1, endHour: 30 })).toEqual(
      kl(),
    );
    expect(
      normalizePeakHoursConfig({ enabled: false, startHour: 19, endHour: 22 }),
    ).toMatchObject({ enabled: false, startHour: 19, endHour: 22 });
    // 心跳配置整体 normalize 时保留高峰配置
    const cfg = normalizeSourceHeartbeatConfig({
      peakHours: { ...kl(), startHour: 18, lastRunAt: '2026-01-01T12:00:00Z' },
    });
    expect(cfg.peakHours).toMatchObject({
      startHour: 18,
      lastRunAt: '2026-01-01T12:00:00Z',
    });
  });

  it('judges the window in the configured timezone (end exclusive)', () => {
    // 12:00Z = 20:00 吉隆坡 (UTC+8)
    expect(isWithinPeakHours(kl(), new Date('2026-01-01T12:00:00Z'))).toBe(
      true,
    );
    expect(isWithinPeakHours(kl(), new Date('2026-01-01T14:59:00Z'))).toBe(
      true,
    );
    // 15:00Z = 23:00 吉隆坡，结束小时不含
    expect(isWithinPeakHours(kl(), new Date('2026-01-01T15:00:00Z'))).toBe(
      false,
    );
    // 同一时刻 UTC 的 20 点不是吉隆坡的高峰
    expect(isWithinPeakHours(kl(), new Date('2026-01-01T20:00:00Z'))).toBe(
      false,
    );
    // 换成 UTC 时区后判断随之改变
    expect(
      isWithinPeakHours(
        kl({ timezone: 'UTC' }),
        new Date('2026-01-01T20:00:00Z'),
      ),
    ).toBe(true);
  });

  it('handles windows that cross midnight', () => {
    const peak = kl({ startHour: 22, endHour: 2 });
    // 吉隆坡 22:30 / 01:30 在窗口内，02:00 / 12:00 不在
    expect(isWithinPeakHours(peak, new Date('2026-01-01T14:30:00Z'))).toBe(
      true,
    );
    expect(isWithinPeakHours(peak, new Date('2026-01-01T17:30:00Z'))).toBe(
      true,
    );
    expect(isWithinPeakHours(peak, new Date('2026-01-01T18:00:00Z'))).toBe(
      false,
    );
    expect(isWithinPeakHours(peak, new Date('2026-01-01T04:00:00Z'))).toBe(
      false,
    );
    // 午夜之后仍算前一天开始的那一场
    expect(getPeakSessionDate(peak, new Date('2026-01-01T14:30:00Z'))).toBe(
      '2026-01-01',
    );
    expect(getPeakSessionDate(peak, new Date('2026-01-01T17:30:00Z'))).toBe(
      '2026-01-01',
    );
  });

  it('is due once per session, regardless of the heartbeat interval', () => {
    const config = (extra = {}) =>
      normalizeSourceHeartbeatConfig({ intervalMinutes: 1440, ...extra });
    const inPeak = new Date('2026-01-01T12:30:00Z'); // 吉隆坡 20:30
    expect(isPeakProbeDue(config(), inPeak)).toBe(true);
    expect(isPeakProbeDue(config(), new Date('2026-01-01T10:00:00Z'))).toBe(
      false,
    );

    // 今天已经测过 → 不再测；第二天再测
    const done = config({
      peakHours: { ...kl(), lastRunAt: '2026-01-01T12:05:00Z' },
    });
    expect(isPeakProbeDue(done, new Date('2026-01-01T13:30:00Z'))).toBe(false);
    expect(isPeakProbeDue(done, new Date('2026-01-02T12:30:00Z'))).toBe(true);

    // 跨午夜窗口：23 点测过，次日凌晨同一场不再测
    const night = config({
      peakHours: {
        ...kl({ startHour: 22, endHour: 2 }),
        lastRunAt: '2026-01-01T14:10:00Z', // 吉隆坡 22:10
      },
    });
    expect(isPeakProbeDue(night, new Date('2026-01-01T17:30:00Z'))).toBe(false);
    expect(isPeakProbeDue(night, new Date('2026-01-02T14:30:00Z'))).toBe(true);

    expect(
      isPeakProbeDue(config({ peakHours: kl({ enabled: false }) }), inPeak),
    ).toBe(false);
    expect(isPeakProbeDue(config({ enabled: false }), inPeak)).toBe(false);
  });

  it('uses the smaller of peak and last speed when the peak is within 3 days', () => {
    const now = Date.parse('2026-01-10T00:00:00Z');
    const at = (daysAgo) => new Date(now - daysAgo * 86400000).toISOString();
    const base = { key: 'a', lastHeartbeatSpeedMbps: 10 };
    expect(
      getEffectiveSpeedMbps(
        { ...base, lastPeakSpeedMbps: 3, lastPeakAt: at(2) },
        now,
      ),
    ).toBe(3);
    // 高峰比日常还快，仍取较小值
    expect(
      getEffectiveSpeedMbps(
        { ...base, lastPeakSpeedMbps: 30, lastPeakAt: at(2) },
        now,
      ),
    ).toBe(10);
    expect(
      getEffectiveSpeedMbps(
        { ...base, lastPeakSpeedMbps: 3, lastPeakAt: at(4) },
        now,
      ),
    ).toBe(10);
    expect(getEffectiveSpeedMbps({ key: 'a' }, now)).toBeUndefined();
  });

  it('ranks by effective (peak-aware) speed', () => {
    const now = Date.parse('2026-01-10T00:00:00Z');
    const recent = new Date(now - 86400000).toISOString();
    const ranked = rankSourcesByQuality(
      [
        {
          key: 'fast_by_day',
          lastHeartbeatStatus: 'valid',
          lastHeartbeatSpeedMbps: 12,
          lastPeakSpeedMbps: 2,
          lastPeakAt: recent,
        },
        {
          key: 'steady',
          lastHeartbeatStatus: 'valid',
          lastHeartbeatSpeedMbps: 6,
          lastPeakSpeedMbps: 5,
          lastPeakAt: recent,
        },
      ],
      now,
    );
    expect(ranked.map((s) => s.key)).toEqual(['steady', 'fast_by_day']);
  });

  it('a peak run records peak speed and the session on sources and config', async () => {
    const config = {
      SourceConfig: [
        {
          key: 'ok',
          name: 'ok',
          api: 'https://ok.example.com/api',
          from: 'custom',
        },
        {
          key: 'bad',
          name: 'bad',
          api: 'https://bad.example.com/api',
          from: 'custom',
        },
      ],
      SourceHeartbeatConfig: normalizeSourceHeartbeatConfig(),
    };
    const now = new Date('2026-01-01T12:30:00Z');
    const probeFn = async (source) =>
      source.key === 'ok'
        ? {
            key: 'ok',
            name: 'ok',
            valid: true,
            status: 'valid',
            message: 'ok',
            latencyMs: 80,
            speedMbps: 7.5,
          }
        : {
            key: 'bad',
            name: 'bad',
            valid: false,
            status: 'invalid',
            message: 'down',
          };

    const peakRun = await runSourceHeartbeat(config, {
      probeFn,
      now,
      peak: true,
    });
    const ok = peakRun.config.SourceConfig.find((s) => s.key === 'ok');
    const bad = peakRun.config.SourceConfig.find((s) => s.key === 'bad');
    expect(ok.lastPeakSpeedMbps).toBe(7.5);
    expect(ok.lastPeakAt).toBe(now.toISOString());
    expect(bad.lastPeakSpeedMbps).toBeUndefined();
    expect(peakRun.config.SourceHeartbeatConfig.peakHours.lastRunAt).toBe(
      now.toISOString(),
    );
    expect(isPeakProbeDue(peakRun.config.SourceHeartbeatConfig, now)).toBe(
      false,
    );

    // 普通心跳不写高峰字段
    const normalRun = await runSourceHeartbeat(
      {
        SourceConfig: [
          {
            key: 'ok',
            name: 'ok',
            api: 'https://ok.example.com/api',
            from: 'custom',
          },
        ],
      },
      { probeFn, now },
    );
    expect(normalRun.config.SourceConfig[0].lastHeartbeatSpeedMbps).toBe(7.5);
    expect(normalRun.config.SourceConfig[0].lastPeakSpeedMbps).toBeUndefined();
  });
});

it('搜索前 10 个源优先选高清，只有候选不足时才补入高速 480p', () => {
  const hd = Array.from({ length: 10 }, (_, i) => ({
    key: 'hd' + i,
    lastHeartbeatHeight: 720,
    lastHeartbeatSpeedMbps: 6,
    lastHeartbeatStatus: 'valid',
  }));
  const sd = {
    key: 'sd',
    lastHeartbeatSpeedMbps: 200,
    lastHeartbeatStatus: 'valid',
    lastHeartbeatHeight: 480,
  };
  expect(selectTopQualitySources([sd, ...hd], 10)).toEqual(hd);
  expect(selectTopQualitySources([sd, hd[0]], 10)).toEqual([hd[0], sd]);
  expect(
    selectTopQualitySources([{ ...hd[0], cooling: true }, hd[1]], 1),
  ).toEqual([hd[1]]);
  expect(
    selectTopQualitySources(
      [
        { ...sd, lastHeartbeatHeight: undefined, observedHeight: 480 },
        { key: 'unknown' },
      ],
      1,
    )[0].key,
  ).toBe('unknown');
});

it('采样只认明确画质，并限制历史样本数量，优先达到管理员设置的源', () => {
  const {
    sampleCatalogHeights,
    recordQualitySamples,
  } = require('../src/lib/source-heartbeat');
  expect(
    sampleCatalogHeights([
      { vod_name: '2025年 第480集' },
      { vod_name: '普通话 480P' },
      { vod_remarks: '1080p' },
    ]),
  ).toEqual([480, 1080]);
  const sd = { key: 'sd' };
  for (let i = 0; i < 15; i++)
    recordQualitySamples(sd, { valid: true, samples: [480, 480, 480] });
  expect(sd.qualitySamples).toHaveLength(30);
  const hd = {
    key: 'hd',
    lastHeartbeatHeight: 720,
    lastHeartbeatSpeedMbps: 100,
    preferredMinHeight: 1080,
  };
  const full = {
    key: 'full',
    lastHeartbeatHeight: 1080,
    lastHeartbeatSpeedMbps: 10,
    preferredMinHeight: 1080,
  };
  expect(selectTopQualitySources([sd, hd, full], 2)).toEqual([full, hd]);
});
