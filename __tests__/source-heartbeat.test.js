/* global describe, expect, it */

const {
  buildHeartbeatUrl,
  countActiveValidSources,
  DEFAULT_PRESET_VIDEO_SOURCES,
  extractFirstM3u8UrlFromVodList,
  isHeartbeatDue,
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

  it('counts unchecked and skipped sources as valid but not failing or disabled ones', () => {
    expect(
      countActiveValidSources([
        { disabled: false },
        { disabled: false, lastHeartbeatStatus: 'valid' },
        { disabled: false, lastHeartbeatStatus: 'invalid' },
        { disabled: true, lastHeartbeatStatus: 'valid' },
      ]),
    ).toBe(2);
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
