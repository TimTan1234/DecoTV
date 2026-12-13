#!/usr/bin/env node
/**
 * Trusted mock of the DecoTV TVBox Bridge /v1 contract. It loads no plugins.
 *
 *   BRIDGE_TOKEN=secret MOCK_MEDIA_BASE=http://203.0.113.4:8000 \
 *     node scripts/fixtures/tvbox-bridge-mock.cjs
 *   # DecoTV: TVBOX_BRIDGE_URL=http://127.0.0.1:8080 TVBOX_BRIDGE_TOKEN=secret
 *
 * MOCK_MEDIA_BASE must be a public HTTP(S) origin; DecoTV rejects private
 * media. It is expected to serve scripts/fixtures/tvbox-media-fixture.py
 * paths (/signed/index.m3u8?exp=..., /broken/index.m3u8).
 *
 * Every POST is checked against configId, revision and identity like a real
 * adapter. The identity is a digest of MOCK_PLUGIN_VERSION, the revision and
 * the site list, so changing either invalidates DecoTV approvals.
 *
 * Sources: demo (plays), broken (media 404), hang (play never answers),
 * login-site (registered unavailable). All details are "Fixture Show" (2024)
 * with two episodes, matching the local CMS fixture for automatic recovery.
 * Scenarios: query "slow" never answers; MOCK_MEDIA_TTL_S sets the signed
 * media lifetime (expiresAt is reported as null, like the real plugins);
 * MOCK_PLAY_DELAY_MS delays play answers for episode ep-2 (late results).
 */
const { createHash } = require('node:crypto');
const http = require('node:http');

const port = Number(process.env.PORT || 8080);
const token = process.env.BRIDGE_TOKEN || '';
const configId = process.env.BRIDGE_CONFIG_ID || 'default';
const mediaBase = (process.env.MOCK_MEDIA_BASE || 'https://example.com').replace(/\/+$/, '');
const revision = Number(process.env.MOCK_REVISION || 1);
const ttl = Number(process.env.MOCK_MEDIA_TTL_S || 600);
const ttlSeq = (process.env.MOCK_TTL_SEQUENCE || '')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const playDelay = Number(process.env.MOCK_PLAY_DELAY_MS || 0);
const searchDelay = Number(process.env.MOCK_SEARCH_DELAY_MS || 0);
const segmentDelay = process.env.MOCK_SEGMENT_DELAY || '';
const playHeaders = process.env.MOCK_PLAY_HEADERS ? JSON.parse(process.env.MOCK_PLAY_HEADERS) : {};
const extraSourcesEnabled = process.env.MOCK_EXTRA_SOURCES === '1';

const sources = [
  { sourceId: 'demo', name: 'Bridge 演示站' },
  { sourceId: 'broken', name: 'Bridge 失效站' },
  { sourceId: 'hang', name: 'Bridge 挂起站' },
  ...(extraSourcesEnabled
    ? [
        { sourceId: 'demo2', name: 'Bridge 备用站' },
        { sourceId: 'bad-year', name: 'Bridge 错年站' },
        { sourceId: 'bad-ep', name: 'Bridge 缺集站' },
        { sourceId: 'probe-fail', name: 'Bridge 假探站' },
      ]
    : []),
  {
    sourceId: 'login-site',
    name: '需登录站点',
    unavailableReason: '需要账号授权',
  },
].map((source) => ({
  ...source,
  capabilities: { search: true, detail: true, play: true },
}));
const identity = `mock:${createHash('sha256')
  .update(JSON.stringify([process.env.MOCK_PLUGIN_VERSION || 'mock-1', revision, sources]))
  .digest('hex')}`;
const playable = new Set([
  'demo',
  'broken',
  'hang',
  ...(extraSourcesEnabled ? ['demo2', 'bad-year', 'bad-ep', 'probe-fail'] : []),
]);
const counters = { search: 0, detail: 0, play: 0, demoPlay: 0 };

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const fail = (res, status, code, stage, retryable = false) =>
  send(res, status, { code, stage, retryable, requestId: res.requestId });

http
  .createServer((req, res) => {
    res.requestId = req.headers['x-request-id'] || '';
    if (token && req.headers.authorization !== `Bearer ${token}`)
      return fail(res, 401, 'unauthorized', 'auth');
    const url = new URL(req.url, 'http://bridge');
    if (req.method === 'GET' && url.pathname === '/v1/health')
      return send(res, 200, {
        ready: true,
        version: 'mock-1',
        capabilities: ['search', 'detail', 'play'],
      });
    if (req.method === 'GET' && url.pathname === '/v1/counters')
      return send(res, 200, counters);
    if (req.method === 'GET' && url.pathname === '/v1/sources') {
      if (url.searchParams.get('configId') !== configId)
        return fail(res, 403, 'config-not-approved', 'sources');
      return send(res, 200, { configId, revision, identity, sources });
    }
    if (req.method !== 'POST') return fail(res, 404, 'not-found', 'route');
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return fail(res, 400, 'bad-request', 'route');
      }
      if (body.configId !== configId || body.revision !== revision)
        return fail(res, 409, 'revision-mismatch', 'route');
      if (body.identity !== identity)
        return fail(res, 409, 'identity-mismatch', 'route');
      if (!playable.has(body.sourceId))
        return fail(res, 403, 'source-not-approved', 'route');
      const stage = url.pathname.slice(4);
      if (stage in counters) counters[stage] += 1;
      if (stage === 'search') {
        if (body.query === 'slow') return; // never answers; caller deadline applies
        const replySearch = () =>
          send(res, 200, {
            items: [
              {
                videoId: `/vod/${body.sourceId}.html`,
                title: body.query,
                year: body.sourceId === 'bad-year' ? '2020' : '2024',
                poster: '',
                remarks: body.sourceId === 'bad-ep' ? '全 1 集' : '全 2 集',
              },
            ],
            nextPage: null,
          });
        return searchDelay ? setTimeout(replySearch, searchDelay) : replySearch();
      }
      if (stage === 'detail') {
        const eps =
          body.sourceId === 'bad-ep'
            ? [{ episodeId: 'ep-1', title: '第1集', order: 1 }]
            : [
                { episodeId: 'ep-1', title: '第1集', order: 1 },
                { episodeId: 'ep-2', title: '第2集', order: 2 },
              ];
        return send(res, 200, {
          video: {
            videoId: body.videoId,
            title: 'Fixture Show',
            year: body.sourceId === 'bad-year' ? '2020' : '2024',
          },
          lines: [
            {
              lineId: 'line-1',
              name: '线路一',
              episodes: eps,
            },
          ],
        });
      }
      if (stage === 'play') {
        if (body.sourceId === 'hang') return;
        const seq = body.sourceId === 'demo' ? counters.demoPlay++ : counters.play;
        const effectiveTtl = ttlSeq.length ? (ttlSeq[seq] ?? ttlSeq[ttlSeq.length - 1]) : ttl;
        const exp = Math.floor(Date.now() / 1000) + effectiveTtl;
        const playlist = process.env.MOCK_MASTER_PLAYLIST === '1' ? 'master.m3u8' : 'index.m3u8';
        const subStatus = process.env.MOCK_SUB_STATUS ? `&subcode=${process.env.MOCK_SUB_STATUS}` : '';
        const forceCode = process.env.MOCK_FORCE_CODE ? `&code=${process.env.MOCK_FORCE_CODE}` : '';
        let path;
        if (body.sourceId === 'broken') path = '/broken/index.m3u8';
        else if (body.sourceId === 'probe-fail') path = '/probe-ok-media-fail/index.m3u8';
        else if (process.env.MOCK_PLAY_PATH) path = process.env.MOCK_PLAY_PATH;
        else path = `/signed/v${seq + 1}/${playlist}?exp=${exp}${segmentDelay ? `&d=${segmentDelay}` : ''}${subStatus}${forceCode}`;
        const reply = () =>
          send(res, 200, {
            type: process.env.MOCK_MEDIA_TYPE || 'hls',
            url: mediaBase + path,
            headers: playHeaders,
            expiresAt: null,
          });
        return body.episodeId === 'ep-2' && playDelay
          ? setTimeout(reply, playDelay)
          : reply();
      }
      return fail(res, 404, 'not-found', 'route');
    });
  })
  .listen(port, () => console.log(`TVBox Bridge mock on :${port}`));
