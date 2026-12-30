/** @jest-environment node */

/* global describe, expect, it, jest */

const {
  inspectHlsPlaylist,
  probePlaybackUrl,
  selectEffectivePlaybackTarget,
} = require('../src/lib/playback-probe');
const {
  selectImmediatePlaybackUrl,
} = require('../src/lib/player/playback-source');

describe('playback probe playlist inspection', () => {
  it('extracts variant playlist and quality from a master playlist', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720',
      '720p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080',
      '1080p/index.m3u8',
    ].join('\n');

    const result = inspectHlsPlaylist(
      playlist,
      'https://cdn.example.com/movie/master.m3u8',
    );

    expect(result.isHls).toBe(true);
    expect(result.isMaster).toBe(true);
    expect(result.quality).toBe('1080p');
    expect(result.firstVariantUrl).toBe(
      'https://cdn.example.com/movie/1080p/index.m3u8',
    );
  });

  it('extracts the first media segment from a variant playlist', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6,',
      '../segments/0001.ts',
      '#EXTINF:6,',
      '../segments/0002.ts',
    ].join('\n');

    const result = inspectHlsPlaylist(
      playlist,
      'https://cdn.example.com/movie/720p/index.m3u8',
    );

    expect(result.isHls).toBe(true);
    expect(result.isMaster).toBe(false);
    expect(result.firstSegmentUrl).toBe(
      'https://cdn.example.com/movie/segments/0001.ts',
    );
  });
});

describe('playback proxy fallback selection', () => {
  const proxyUrl =
    'https://decotv.example.com/api/proxy/m3u8-filter?url=https%3A%2F%2Fcdn.example.com%2Fmovie.m3u8';
  const directUrl = 'https://cdn.example.com/movie.m3u8';

  it('preserves the proxy when a probe reports an upstream URL', () => {
    expect(
      selectEffectivePlaybackTarget({
        playbackUrl: proxyUrl,
        resolvedUrl: directUrl,
        proxied: true,
      }),
    ).toEqual({
      playbackUrl: proxyUrl,
      resolvedUrl: proxyUrl,
      proxied: true,
    });
  });

  it('recognizes a pre-signed HLS URL while preserving private library routing', () => {
    for (const [url, proxied] of [
      [proxyUrl, true],
      ['/api/private-library/stream?id=1', false],
    ]) {
      expect(
        selectEffectivePlaybackTarget({
          playbackUrl: url,
          resolvedUrl: directUrl,
          proxied: false,
        }),
      ).toEqual({ playbackUrl: url, resolvedUrl: url, proxied });
    }
  });

  it('ignores stale direct cache entries for internal proxy URLs', () => {
    const cacheKey = `source-a|${proxyUrl}`;
    const cache = new Map([[cacheKey, directUrl]]);

    expect(
      selectImmediatePlaybackUrl({
        rawUrl: proxyUrl,
        sourceKey: 'source-a',
        currentSourceKey: '',
        cache,
        origin: 'https://decotv.example.com',
      }),
    ).toEqual({
      url: proxyUrl,
      cacheKey,
      fromCache: false,
    });
  });

  it('stays on the proxy when it returns non-HLS content', async () => {
    const directManifest = 'https://decotv.example.com/upstream/movie.m3u8';
    const malformedProxyUrl =
      'https://decotv.example.com/api/proxy/m3u8-filter?url=' +
      encodeURIComponent(directManifest);
    const originalFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        new Response('<html>upstream error</html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('#EXTM3U\n#EXTINF:6,\nsegment-1.ts', {
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0, 1, 2, 3]), {
          headers: { 'Content-Type': 'video/mp2t' },
        }),
      );

    try {
      const result = await probePlaybackUrl(malformedProxyUrl, {
        request: new Request('https://decotv.example.com/api/playback/probe'),
        timeoutMs: 1000,
        mediaType: 'hls',
      });

      expect(result.status).toBe('failed');
      expect(result.resolvedUrl).toBe(malformedProxyUrl);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('keeps a failed proxied segment on the signed path', async () => {
    const directManifest = 'https://decotv.example.com/upstream/movie.m3u8';
    const proxyManifest =
      'https://decotv.example.com/api/proxy/m3u8-filter?url=' +
      encodeURIComponent(directManifest);
    const proxySegment =
      'https://decotv.example.com/api/proxy/m3u8-asset?url=' +
      encodeURIComponent('https://decotv.example.com/upstream/segment-1.ts');
    const originalFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(`#EXTM3U\n#EXTINF:6,\n${proxySegment}`, {
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        }),
      )
      .mockResolvedValueOnce(new Response('timeout', { status: 504 }))
      .mockResolvedValueOnce(
        new Response('#EXTM3U\n#EXTINF:6,\nsegment-1.ts', {
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0, 1, 2, 3]), {
          headers: { 'Content-Type': 'video/mp2t' },
        }),
      );

    try {
      const result = await probePlaybackUrl(proxyManifest, {
        request: new Request('https://decotv.example.com/api/playback/probe'),
        timeoutMs: 1000,
        mediaType: 'hls',
      });

      expect(result.status).toBe('failed');
      expect(result.resolvedUrl).toBe(proxyManifest);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('probes the original manifest first when client direct is on, keeping the proxy url as the playback url', async () => {
    const directManifest = 'https://decotv.example.com/upstream/movie.m3u8';
    const proxyManifest =
      'https://decotv.example.com/api/proxy/m3u8-filter?url=' +
      encodeURIComponent(directManifest) +
      '&sig=abc';
    const originalFetch = global.fetch;
    const originalFlag = process.env.M3U8_DIRECT_MEDIA;
    process.env.M3U8_DIRECT_MEDIA = 'true';
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        new Response('#EXTM3U\n#EXTINF:6,\nsegment-1.ts', {
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0, 1, 2, 3]), {
          headers: { 'Content-Type': 'video/mp2t' },
        }),
      );

    try {
      const result = await probePlaybackUrl(proxyManifest, {
        request: new Request('https://decotv.example.com/api/playback/probe'),
        timeoutMs: 1000,
        mediaType: 'hls',
      });

      expect(result.status).toBe('ok');
      expect(result.resolvedUrl).toBe(proxyManifest);
      // 第一个请求直接打向原始清单，没有绕自己的代理接口
      expect(String(global.fetch.mock.calls[0][0])).toBe(directManifest);
    } finally {
      global.fetch = originalFetch;
      if (originalFlag === undefined) delete process.env.M3U8_DIRECT_MEDIA;
      else process.env.M3U8_DIRECT_MEDIA = originalFlag;
    }
  });
});

describe('HLS 分片抽测', () => {
  const url = 'https://decotv.example.com/episode2.m3u8';
  const manifest =
    '#EXTM3U\n#EXTINF:1580,\nfirst.ts\n#EXTINF:7.5,\nbad.ts\n#EXTINF:800,\nlast.ts';
  it('按真实时长定位 26:20 的分片边界，优先验证该位置', () => {
    expect(
      inspectHlsPlaylist(manifest, url, 1580).samples.map(
        (s) => new URL(s).pathname,
      ),
    ).toEqual(['/bad.ts', '/first.ts', '/last.ts']);
    expect(inspectHlsPlaylist(manifest, url, 1579.9).samples[0]).toMatch(
      /first.ts$/,
    );
  });
  it('起播时抽测开头、中间和后段，重复地址不重复请求', () => {
    const playlist =
      '#EXTM3U\n' +
      Array.from({ length: 10 }, (_, i) => '#EXTINF:5,\n' + i + '.ts').join(
        '\n',
      );
    expect(
      inspectHlsPlaylist(playlist, url)
        .samples.map((s) => new URL(s).pathname)
        .sort(),
    ).toEqual(['/0.ts', '/5.ts', '/8.ts']);
    expect(
      inspectHlsPlaylist('#EXTM3U\n#EXTINF:1,\na.ts', url).samples,
    ).toHaveLength(1);
  });
  it.each([404, 200])(
    '分片返回错误页 HTTP %i 时不应被判为可播',
    async (status) => {
      const original = global.fetch;
      global.fetch = jest.fn(async (target) => {
        if (String(target) === url) return new Response(manifest);
        if (String(target).endsWith('bad.ts'))
          return new Response('<html>error</html>', {
            status,
            headers: { 'content-type': 'text/html' },
          });
        return new Response(new Uint8Array([1, 2, 3]));
      });
      try {
        const result = await probePlaybackUrl(url, {
          request: new Request('https://decotv.example.com/api/playback/probe'),
          mediaType: 'hls',
          timeoutMs: 1000,
          position: 1580,
          sample: true,
        });
        expect(result.status).toBe('failed');
        expect(result.failureKind).toBe('fragment');
        expect(global.fetch).toHaveBeenCalledTimes(4);
      } finally {
        global.fetch = original;
      }
    },
  );
});

it('按实际高度识别宽屏 480p，不把音轨或缩略图当成高清源', () => {
  const playlist =
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8"\n#EXT-X-I-FRAME-STREAM-INF:RESOLUTION=1920x1080,URI="thumbnails.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x480\nwide.m3u8';
  expect(
    inspectHlsPlaylist(playlist, 'https://example.org/m.m3u8'),
  ).toMatchObject({
    firstVariantUrl: 'https://example.org/wide.m3u8',
    quality: '480p',
    bandwidthBps: 800000,
  });
});

it('分片测速包含等待响应和读取内容的完整时间', async () => {
  const original = global.fetch;
  let now = 10000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  global.fetch = jest
    .fn()
    .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:2,\nsegment.ts'))
    .mockImplementationOnce(async () => {
      now += 600;
      const body = new ReadableStream(
        {
          pull(controller) {
            now += 400;
            controller.enqueue(new Uint8Array(256 * 1024));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body);
    });
  try {
    const result = await probePlaybackUrl(
      'https://decotv.example.com/movie.m3u8',
      {
        request: new Request('https://decotv.example.com/api/playback/probe'),
        timeoutMs: 3000,
        mediaType: 'hls',
      },
    );
    expect(result.speedKBps).toBe(256);
  } finally {
    clock.mockRestore();
    global.fetch = original;
  }
});

it('checks the init resource active at the resume position before accepting fMP4', async () => {
  const old = global.fetch;
  global.fetch = jest
    .fn()
    .mockResolvedValueOnce(
      new Response(
        '#EXTM3U\n#EXT-X-MAP:URI="intro.mp4"\n#EXTINF:6,\n0.m4s\n#EXT-X-MAP:URI="main.mp4"\n#EXTINF:8,\n1.m4s\n#EXT-X-ENDLIST',
      ),
    )
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  try {
    const result = await probePlaybackUrl('https://tv.example/play.m3u8', {
      mediaType: 'hls',
      timeoutMs: 1000,
      request: new Request('https://tv.example/api/playback/probe'),
      position: 7,
    });
    expect(result).toMatchObject({
      status: 'failed',
      playable: false,
      httpStatus: 404,
      failureKind: 'fragment',
    });
    expect(global.fetch.mock.calls[1][0]).toBe('https://tv.example/main.mp4');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  } finally {
    global.fetch = old;
  }
});

it('a seekable file supplies a stable recovery identity without query parameters', async () => {
  const old = global.fetch;
  global.fetch = jest.fn().mockResolvedValueOnce(
    new Response('video', {
      status: 206,
      headers: { 'content-type': 'video/mp4' },
    }),
  );
  try {
    const result = await probePlaybackUrl(
      'https://tv.example/clip.mp4?token=private',
      {
        mediaType: 'file',
        lightweight: true,
        timeoutMs: 1000,
        request: new Request('https://tv.example/api/playback/probe'),
      },
    );
    expect(result.mediaFingerprint).toMatch(/^tv\.example\|[0-9a-f]{24}$/);
    expect(global.fetch.mock.calls[0][1].headers.get('range')).toBe(
      'bytes=0-98303',
    );
  } finally {
    global.fetch = old;
  }
});
