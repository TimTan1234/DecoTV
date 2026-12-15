/** @jest-environment node */
jest.mock('@/lib/config', () => ({ getConfig: async () => ({}) }));
jest.mock('@/lib/proxy-security', () => ({
  ...jest.requireActual('@/lib/proxy-security'),
  fetchWithValidatedRedirects: jest.fn(),
}));
const { fetchWithValidatedRedirects } = require('@/lib/proxy-security');
const { signM3U8ProxyRequest } = require('@/lib/m3u8-proxy');
const { GET: asset } = require('@/app/api/proxy/m3u8-asset/route');
const { GET: playlist } = require('@/app/api/proxy/m3u8-filter/route');

// A complete 73-byte 1x1 RGB PNG, including IDAT and IEND.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAEElEQVR4nGIA6D9A/wH7DwAF/gL+HSuFngAAAABJRU5ErkJggg==',
  'base64',
);
const ts = Buffer.alloc(188 * 90);
for (let i = 0; i < ts.length; i += 188) ts.set([0x47, 0x40, 0, 0x10], i);
const wrapped = Buffer.concat([png, ts]);
const signed = (path, url) =>
  'http://localhost/api/proxy/' +
  path +
  '?' +
  new URLSearchParams({ url, sig: signM3U8ProxyRequest(url) });

test('extensionless HLS segments pass through the signed proxy and lose only the PNG', async () => {
  const direct = process.env.M3U8_DIRECT_MEDIA;
  delete process.env.M3U8_DIRECT_MEDIA;
  try {
    fetchWithValidatedRedirects.mockResolvedValueOnce(
      new Response(
        '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nchunk001\n#EXT-X-ENDLIST\n',
        { headers: { 'content-type': 'application/vnd.apple.mpegurl' } },
      ),
    );
    const list = await playlist(
      new Request(signed('m3u8-filter', 'https://cdn.example/index.m3u8')),
    );
    const segment = (await list.text())
      .split('\n')
      .find((line) => line.includes('m3u8-asset'));
    expect(segment).toContain('kind=segment');
    const stream = new ReadableStream({
      start(controller) {
        for (const [a, b] of [
          [0, 3],
          [3, 71],
          [71, 191],
          [191, 6000],
          [6000, wrapped.length],
        ])
          controller.enqueue(wrapped.subarray(a, b));
        controller.close();
      },
    });
    fetchWithValidatedRedirects.mockResolvedValueOnce(
      new Response(stream, {
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(wrapped.length),
        },
      }),
    );
    const res = await asset(new Request(segment));
    expect(res.headers.get('content-type')).toBe('video/mp2t');
    expect(res.headers.get('content-length')).toBe(String(ts.length));
    expect(Buffer.from(await res.arrayBuffer()).equals(ts)).toBe(true);
  } finally {
    if (direct !== undefined) process.env.M3U8_DIRECT_MEDIA = direct;
  }
});

test.each([
  ['ordinary PNG', png, 'segment', 200],
  ['invalid payload', Buffer.concat([png, Buffer.alloc(600)]), 'segment', 200],
  [
    'bad PNG chunk',
    Buffer.concat([png.subarray(0, -1), Buffer.from([0]), ts]),
    'segment',
    200,
  ],
  ['key', wrapped, 'key', 200],
  ['map', wrapped, 'map', 200],
  ['range', wrapped, 'segment', 206],
  ['raw TS', ts, 'segment', 200],
  ['opaque bytes', Buffer.alloc(500, 0xdd), 'segment', 200],
])('preserves %s bytes', async (_, bytes, kind, status) => {
  fetchWithValidatedRedirects.mockResolvedValueOnce(
    new Response(bytes, { status, headers: { 'Content-Type': 'image/png' } }),
  );
  const res = await asset(
    new Request(
      signed('m3u8-asset', 'https://cdn.example/s.png') + '&kind=' + kind,
      status === 206 ? { headers: { Range: 'bytes=0-' } } : {},
    ),
  );
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toBe(
    bytes === ts ? 'video/mp2t' : 'image/png',
  );
  expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
});
