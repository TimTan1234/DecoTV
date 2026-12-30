/** @jest-environment node */

jest.mock('@/lib/search-expansion', () => ({
  ...jest.requireActual('@/lib/search-expansion'),
  findApiSite: jest.fn(),
}));
jest.mock('@/lib/tvbox/bridge-client', () => {
  const actual = jest.requireActual('@/lib/tvbox/bridge-client');
  return {
    ...actual,
    bridgeApi: { ...actual.bridgeApi, play: jest.fn(), detail: jest.fn() },
  };
});

const { findApiSite } = require('@/lib/search-expansion');
const { bridgeApi, BridgeError } = require('@/lib/tvbox/bridge-client');
const { shouldRefreshBridgeMedia } = require('@/lib/tvbox/bridge-policy');
const {
  cachedLines,
  episodeChoices,
  forgetLines,
  rememberLines,
} = require('@/lib/tvbox/episode-lines');
const {
  forgetBridgeMedia,
  resolveBridgeEpisode,
  rememberPlayedLine,
} = require('@/lib/tvbox/playback-cache');
const {
  encodeBridgeVideoId,
  getBridgeDetail,
  parseBridgeEpisodeReference,
} = require('@/lib/tvbox/source-adapters');

const site = {
  key: 'bridge_0123456789abcdef',
  api: 'bridge://test',
  name: 'Test',
  bridgeSourceId: 'Test',
  bridgeRevision: 1,
  bridgeIdentity: 'sha256:' + 'a'.repeat(64),
  bridgeAuto: true,
};
const opts = { username: 'alice', origin: 'https://example.test', auto: true };
const video = { title: 'Show', videoId: 'one' };
const episodes = (prefix, idx) =>
  idx.map((n, i) => ({
    episodeId: prefix + n,
    title: prefix === 'a' ? '第' + n + '集' : 'EP0' + n,
    order: i + 1,
  }));
const lines = [
  { lineId: 'original', episodes: episodes('a', [1, 2, 3]) },
  { lineId: 'backup', episodes: episodes('b', [3, 2, 1]) },
];
const delivery = { type: 'hls', url: 'https://cdn.example/ok.m3u8' };
const refusal = (why = 'parser-required') =>
  new BridgeError('unsupported-media', 'play', false, 422, why);
const tried = () => bridgeApi.play.mock.calls.map(([body]) => body.episodeId);
const lookup = async (rows = lines, target = site) => {
  bridgeApi.detail.mockResolvedValue({ video, lines: rows });
  return (await getBridgeDetail(target, encodeBridgeVideoId(video.videoId)))
    .episodes;
};
const resolve = (ref, options = {}) =>
  resolveBridgeEpisode(ref, { ...opts, ...options });
const original = { videoId: 'one', lineId: 'first', episodeId: 'a' };
function choices(a, b, more = []) {
  return episodeChoices(original, [
    { lineId: 'first', rows: [{ id: 'a', title: a }] },
    { lineId: 'second', rows: [{ id: 'b', title: b }, ...more] },
  ]).map((c) => c.episodeId);
}

beforeEach(() => {
  forgetBridgeMedia();
  findApiSite.mockReset().mockResolvedValue(site);
  bridgeApi.detail.mockReset();
  bridgeApi.play.mockReset().mockResolvedValue(delivery);
});
afterEach(() => {
  jest.restoreAllMocks();
  forgetBridgeMedia();
});

test.each([
  ['第十二集', 'EP12'],
  ['第０１集', '1'],
  ['S02E12', 's2e12'],
  ['正片', '高清'],
  ['第5集 上', '第5集上'],
])('selects equivalent labels %s and %s', (a, b) => {
  expect(choices(a, b)).toEqual(['a', 'b']);
});
test.each([
  ['第2集', '第1集'],
  ['第3集', '第3集 预告'],
  ['S2E3', 'S1E3'],
  ['S2E3', 'EP3'],
  ['第1集上', '第1集下'],
  ['第1-2集', '第1集'],
  ['片花', '片花'],
  ['', ''],
  ['正片', '预告'],
  ['第1集', '第1集 番外'],
])('does not replace %s with %s', (a, b) => {
  expect(choices(a, b)).toEqual(['a']);
});
test('does not guess an ambiguous row or reuse the same line twice', () => {
  expect(choices('第1集', '01', [{ id: 'another', title: 'EP1' }])).toEqual([
    'a',
  ]);
  expect(choices('第1集', '01', [{ id: 'b', title: 'EP2' }])).toEqual(['a']);
  const row = { lineId: 'second', rows: [{ id: 'b', title: '01' }] };
  expect(
    episodeChoices(original, [
      { lineId: 'first', rows: [{ id: 'a', title: '01' }] },
      row,
      { ...row },
    ]),
  ).toEqual([original]);
});

test('retains signed public references, retries the same episode once for all concurrent calls', async () => {
  const refs = await lookup();
  const ref = refs[0];
  expect(ref).not.toContain('backup');
  expect(parseBridgeEpisodeReference(ref)).toMatchObject({
    ok: true,
    multi: true,
    episodeId: 'a1',
  });
  expect(parseBridgeEpisodeReference(ref.replace('m=1', 'm=0')).ok).toBe(false);
  expect((await resolve(ref.replace('e=a1', 'e=b1'))).bridgeCode).toBe(
    'invalid-reference',
  );
  expect(bridgeApi.play).not.toHaveBeenCalled();
  bridgeApi.play.mockRejectedValueOnce(refusal());
  const results = await Promise.all([resolve(ref), resolve(ref), resolve(ref)]);
  expect(
    results.every(
      (r) => r.resolved && r.mediaVersion === results[0].mediaVersion,
    ),
  ).toBe(true);
  expect(tried()).toEqual(['a1', 'b1']);
  expect(bridgeApi.play.mock.calls[1][0]).toMatchObject({
    sourceId: 'Test',
    videoId: 'one',
    lineId: 'backup',
    episodeId: 'b1',
  });
  expect(bridgeApi.detail).toHaveBeenCalledTimes(1);
  expect((await resolve(ref)).mediaVersion).toBe(results[0].mediaVersion);
  expect(tried()).toHaveLength(2);
});
test('a probe alone never trains the next episode, played versions are scoped by viewer and identity', async () => {
  const refs = await lookup();
  bridgeApi.play.mockRejectedValueOnce(refusal());
  const first = await resolve(refs[0]);
  await resolve(refs[1]);
  rememberPlayedLine('bob', site, first.mediaVersion);
  rememberPlayedLine(
    'alice',
    { ...site, bridgeRevision: 2 },
    first.mediaVersion,
  );
  await resolve(refs[1], { username: 'bob' });
  rememberPlayedLine('alice', site, first.mediaVersion);
  await resolve(refs[2]);
  await resolve(refs[2], { username: 'bob' });
  expect(tried()).toEqual(['a1', 'b1', 'a2', 'a2', 'b3', 'a3']);
});
test('a bad preferred line is demoted, selection continues on the same site', async () => {
  const refs = await lookup();
  bridgeApi.play.mockRejectedValueOnce(refusal());
  const first = await resolve(refs[0]);
  rememberPlayedLine(opts.username, site, first.mediaVersion);
  bridgeApi.play.mockRejectedValueOnce(refusal('empty-url'));
  expect((await resolve(refs[1])).resolved).toBe(true);
  await resolve(refs[2]);
  expect(tried()).toEqual(['a1', 'b1', 'b2', 'a2', 'a3']);
});
test('missing, stale, or wrong-site catalogues cannot seed fallback requests', async () => {
  const [ref] = await lookup();
  expect(
    cachedLines({ ...site, bridgeIdentity: 'other' }, 'one'),
  ).toBeUndefined();
  expect(cachedLines({ ...site, key: 'other' }, 'one')).toBeUndefined();
  expect(cachedLines(site, 'two')).toBeUndefined();
  forgetLines();
  bridgeApi.detail.mockResolvedValueOnce({ video, lines: [lines[1]] });
  expect((await resolve(ref)).bridgeCode).toBe('reference-missing');
  expect(tried()).toEqual([]);
  bridgeApi.play.mockRejectedValueOnce(refusal());
  expect((await resolve(ref)).resolved).toBe(true);
  expect(tried()).toEqual(['a1', 'b1']);
});
test('single-line TVBox and explicitly selected Legado sources stay single-line', async () => {
  const [single] = await lookup(lines.slice(0, 1));
  expect(single).not.toContain('m=1');
  const manual = { ...site, bridgeProvider: 'legado', bridgeAuto: false };
  findApiSite.mockResolvedValue(manual);
  const [ref] = await lookup(lines, manual);
  expect(ref).not.toContain('m=1');
  bridgeApi.play.mockRejectedValueOnce(refusal());
  expect((await resolve(ref, { auto: false })).resolved).toBe(false);
  expect(tried()).toEqual(['a1']);
});
test('bounds the catalogue and drops revoked rows', () => {
  for (let i = 0; i < 150; i++)
    rememberLines(site, String(i), [
      { lineId: 'a', rows: [] },
      { lineId: 'b', rows: [] },
    ]);
  expect(cachedLines(site, '0')).toBeUndefined();
  expect(cachedLines(site, '149')).toHaveLength(2);
  forgetBridgeMedia(new Set());
  expect(cachedLines(site, '149')).toBeUndefined();
});
test.each([
  ['not-approved', undefined],
  ['auto-not-allowed', { ...site, bridgeAuto: false }],
  ['reference-stale', { ...site, bridgeIdentity: 'new' }],
])('stops before another line on %s', async (code, next) => {
  const [ref] = await lookup();
  bridgeApi.play.mockImplementationOnce(async () => {
    findApiSite.mockResolvedValue(next);
    throw refusal();
  });
  expect((await resolve(ref)).bridgeCode).toBe(code);
  expect(tried()).toEqual(['a1']);
});
test('cancellation and revocation prevent additional upstream work', async () => {
  const [ref] = await lookup();
  const controller = new AbortController();
  bridgeApi.play.mockImplementationOnce(async () => {
    controller.abort();
    throw refusal();
  });
  await expect(
    resolve(ref, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  await new Promise((r) => setImmediate(r));
  expect(tried()).toEqual(['a1']);
  bridgeApi.play.mockImplementationOnce(async () => {
    forgetBridgeMedia();
    throw refusal();
  });
  expect((await resolve(ref)).bridgeCode).toBe('not-approved');
  expect(tried()).toEqual(['a1', 'a1']);
});
test.each([
  'identity-mismatch',
  'revision-mismatch',
  'overloaded',
  'unavailable',
  'not-approved',
  'network',
])('does not fan out a Bridge-wide error: %s', async (code) => {
  const [ref] = await lookup();
  bridgeApi.play.mockRejectedValueOnce(new BridgeError(code, 'play'));
  expect((await resolve(ref)).bridgeCode).toBe(code);
  expect(tried()).toEqual(['a1']);
});
test('reports safe reasons and avoids retry storms when every line refuses direct playback', async () => {
  const [ref] = await lookup();
  bridgeApi.play.mockRejectedValue(refusal());
  const first = await resolve(ref);
  expect(first).toMatchObject({
    resolved: false,
    resolvedUrl: '',
    bridgeCode: 'unsupported-media',
    bridgeReason: 'parser-required',
    attemptedLines: 2,
    error: '线路需要二次解析（已尝试 2 条线路）',
  });
  expect((await resolve(ref)).attemptedLines).toBe(2);
  expect(tried()).toEqual(['a1', 'b1']);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5500);
  bridgeApi.play.mockRejectedValue(
    refusal('https://untrusted.example/private'),
  );
  const unsafe = await resolve(ref);
  expect(unsafe.bridgeReason).toBeUndefined();
  expect(unsafe.error).not.toContain('untrusted');
  expect(tried()).toHaveLength(4);
  clock.mockRestore();
});
test('continues past bad headers and unsafe URLs without publishing them', async () => {
  const [ref] = await lookup([
    ...lines,
    { lineId: 'last', episodes: episodes('c', [1, 2, 3]) },
  ]);
  bridgeApi.play
    .mockResolvedValueOnce({
      ...delivery,
      headers: { Authorization: 'not-supported' },
    })
    .mockResolvedValueOnce({ ...delivery, url: 'http://127.0.0.1/local.m3u8' });
  const result = await resolve(ref);
  expect(result.resolvedUrl).toBe(delivery.url);
  expect(tried()).toEqual(['a1', 'b1', 'c1']);
  expect(result.remainingLines).toBeUndefined();
});
test('on a failed media version skips already-tried lines, including stale simultaneous refreshes', async () => {
  const [ref] = await lookup([
    ...lines,
    { lineId: 'last', episodes: episodes('c', [1, 2, 3]) },
  ]);
  const a = await resolve(ref);
  expect(a.remainingLines).toBe(2);
  const refresh = (version) =>
    resolve(ref, { refresh: true, failedVersion: version });
  const b = await refresh(a.mediaVersion);
  expect(b.remainingLines).toBe(1);
  expect((await refresh(a.mediaVersion)).mediaVersion).toBe(b.mediaVersion);
  const c = await refresh(b.mediaVersion);
  expect(c.remainingLines).toBeUndefined();
  expect(tried()).toEqual(['a1', 'b1', 'c1']);
});
test('reserves time for another line, never gives each line an independent eight-second window', async () => {
  const [ref] = await lookup([
    ...lines,
    { lineId: 'last', episodes: episodes('c', [1, 2, 3]) },
  ]);
  let now = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  bridgeApi.play.mockImplementation(async (_, options) => {
    now += options.timeoutMs;
    throw new BridgeError('timeout', 'play', true);
  });
  const start = now;
  const result = await resolve(ref);
  expect(result.attemptedLines).toBe(3);
  expect(now - start).toBeLessThanOrEqual(8000);
  expect(tried()).toEqual(['a1', 'b1', 'c1']);
});
test('on server errors only switch to an untried alternative, never retry a proxy failure', async () => {
  const [rawUrl] = await lookup();
  const base = { rawUrl, status: 502, alreadyRefreshed: false };
  expect(shouldRefreshBridgeMedia(base)).toBe(false);
  expect(
    shouldRefreshBridgeMedia({
      ...base,
      remainingLines: 1,
      mediaErrorKind: 'upstream-server-error',
    }),
  ).toBe(true);
  for (const mediaErrorKind of [
    'proxy-invalid-signature',
    'proxy-internal-error',
    'proxy-local-overload',
    'upstream-rate-limited',
  ]) {
    expect(
      shouldRefreshBridgeMedia({ ...base, remainingLines: 1, mediaErrorKind }),
    ).toBe(false);
  }
});
test('never treats a generated label as proof of an episode number in another line', async () => {
  const [ref] = await lookup([
    lines[0],
    {
      ...lines[1],
      episodes: lines[1].episodes.map((e) => ({ ...e, generatedTitle: true })),
    },
  ]);
  bridgeApi.play.mockRejectedValueOnce(refusal());
  expect((await resolve(ref)).resolved).toBe(false);
  expect(tried()).toEqual(['a1']);
});
test('a single movie without a label can still use a clearly named movie alternative', async () => {
  const [ref] = await lookup([
    { lineId: 'first', episodes: [{ episodeId: 'a1' }] },
    { lineId: 'second', episodes: [{ episodeId: 'b1', title: '正片' }] },
  ]);
  bridgeApi.play.mockRejectedValueOnce(refusal());
  expect((await resolve(ref)).resolved).toBe(true);
  expect(tried()).toEqual(['a1', 'b1']);
});
test('one cancelled viewer does not prevent another waiting on the same multi-line result', async () => {
  const [ref] = await lookup();
  const controller = new AbortController();
  let reject;
  bridgeApi.play.mockImplementationOnce(
    () =>
      new Promise((_, r) => {
        reject = r;
      }),
  );
  const first = resolve(ref, { signal: controller.signal });
  const second = resolve(ref);
  await new Promise((r) => setImmediate(r));
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  reject(refusal());
  expect((await second).resolved).toBe(true);
  expect(tried()).toEqual(['a1', 'b1']);
});
const longMenu = () =>
  Array.from({ length: 12 }, (_, i) => ({
    lineId: 'line' + (i + 1),
    episodes: episodes(String.fromCharCode(97 + i), [1, 2]),
  }));
function simulatedTimeouts() {
  let now = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  bridgeApi.play.mockImplementation(async (_, options) => {
    now += options.timeoutMs;
    throw new BridgeError('timeout', 'play', true);
  });
  return (ms) => {
    now += ms;
  };
}
test('preserves a line for the next request if the adapter cannot fit in the remaining budget', async () => {
  const [ref] = await lookup(longMenu());
  const advance = simulatedTimeouts();
  bridgeApi.play.mockImplementation(async () => {
    advance(2300);
    throw refusal();
  });
  expect((await resolve(ref)).attemptedLines).toBe(3);
  expect(tried()).toEqual(['a1', 'b1', 'c1']);
  bridgeApi.play.mockResolvedValue(delivery);
  expect((await resolve(ref)).resolved).toBe(true);
  expect(tried().at(-1)).toBe('d1');
});
test('another request picks up untried lines on a 12-line episode, without extending a single round', async () => {
  const [ref] = await lookup(longMenu());
  simulatedTimeouts();
  for (const count of [3, 6, 9]) {
    const start = Date.now();
    const answers = await Promise.all([resolve(ref), resolve(ref)]);
    for (const result of answers) {
      expect(result).toMatchObject({ attemptedLines: count, resolved: false });
    }
    expect(Date.now() - start).toBeLessThanOrEqual(8000);
    expect(tried()).toHaveLength(count);
  }
  bridgeApi.play.mockResolvedValue(delivery);
  const found = await resolve(ref);
  expect(found).toMatchObject({ resolved: true, remainingLines: 2 });
  expect(tried()).toEqual('abcdefghij'.split('').map((f) => f + '1'));
  const fresh = await resolve(ref, {
    refresh: true,
    failedVersion: found.mediaVersion,
  });
  expect(fresh).toMatchObject({ resolved: true, remainingLines: 1 });
  expect(tried().at(-1)).toBe('k1');
});
test.each([
  'another viewer',
  'another episode',
  'expired',
  'revoked',
  'changed rows',
])('an incomplete round is isolated when %s', async (mode) => {
  const rows = longMenu();
  const [ref, second] = await lookup(rows);
  const advance = simulatedTimeouts();
  await resolve(ref);
  expect(tried()).toEqual(['a1', 'b1', 'c1']);
  if (mode === 'expired') advance(61000);
  if (mode === 'revoked') forgetBridgeMedia(new Set());
  if (mode === 'changed rows') {
    rows[2].episodes[0].episodeId = 'replacement';
    await lookup(rows);
  }
  bridgeApi.play.mockResolvedValue(delivery);
  const result = await resolve(
    mode === 'another episode' ? second : ref,
    mode === 'another viewer' ? { username: 'bob' } : {},
  );
  expect(result.resolved).toBe(true);
  expect(tried().at(-1)).toBe(mode === 'another episode' ? 'a2' : 'a1');
});
test('partial progress is cleared by a completed pass and does not train another episode', async () => {
  const [ref, second] = await lookup(longMenu());
  const advance = simulatedTimeouts();
  await resolve(ref);
  bridgeApi.play.mockRejectedValue(refusal());
  const all = await resolve(ref);
  expect(all.attemptedLines).toBe(12);
  expect(new Set(tried()).size).toBe(12);
  advance(6000);
  bridgeApi.play.mockResolvedValue(delivery);
  await resolve(ref);
  await resolve(second);
  expect(tried().slice(-2)).toEqual(['a1', 'a2']);
});
test.each(['empty-url', 'parser-required'])(
  'a single %s is not probed again after a slow sibling, and refresh bypasses the refusal',
  async (reason) => {
    const [ref, other] = await lookup(lines.slice(0, 1));
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    bridgeApi.play.mockRejectedValue(refusal(reason));
    await resolve(ref);
    await resolve(other);
    now += 8500;
    expect((await resolve(ref)).bridgeReason).toBe(reason);
    expect(tried()).toEqual(['a1', 'a2']);
    bridgeApi.play.mockResolvedValue(delivery);
    expect((await resolve(ref, { refresh: true })).resolved).toBe(true);
    now += 2000;
    expect((await resolve(other)).resolved).toBe(true);
    expect(tried()).toEqual(['a1', 'a2', 'a1', 'a2']);
  },
);
test('a single timeout is retried normally without being cached as an empty address', async () => {
  const [ref] = await lookup(lines.slice(0, 1));
  bridgeApi.play.mockRejectedValueOnce(
    new BridgeError('timeout', 'play', true),
  );
  await resolve(ref);
  expect((await resolve(ref)).resolved).toBe(true);
  expect(tried()).toEqual(['a1', 'a1']);
});
