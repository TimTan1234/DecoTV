/* global describe, expect, it */

const {
  buildHeartbeatUrl,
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
        { vod_play_url: 'HD$https://v.example.com/a/index.m3u8#BD$https://v.example.com/b.m3u8' },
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
});
