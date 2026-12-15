#!/usr/bin/env node
// Stand-in for the Meow 20bd82b apiserver used by managed-mode tests. Like
// Meow, it reads $MEOW_DATA/config.sites.json once at start-up, registers
// csp_* sites as Class, Class#2... in file order, echoes ext as text and
// omits type/searchable from /api/sites. It loads no plugin and makes no
// outbound request.
//
// Behaviour flags, read at start-up from $MEOW_DATA/fake-flags.json:
//   missing: ['ClassA']  classes the "plugin" does not contain
//   broken: 'ClassC'     never becomes healthy when this class is configured
//   startMs: 1500        start-up delay before listening
import { appendFileSync, readFileSync } from 'node:fs';
import http from 'node:http';

const data = process.env.MEOW_DATA || '/data';
const port = Number(process.env.MEOW_PORT || 9979);
const started = Date.now();
let config = {};
try {
  config = JSON.parse(readFileSync(`${data}/config.sites.json`, 'utf8'));
} catch {
  config = {};
}
appendFileSync(
  `${data}/fake-starts.log`,
  `${JSON.stringify((config.sites || []).map((site) => site.api))}\n`,
);
let flags = {};
try {
  flags = JSON.parse(readFileSync(`${data}/fake-flags.json`, 'utf8'));
} catch {
  flags = {};
}
const missing = new Set(flags.missing || []);
const rows = [{ key: 'Douban', name: '豆瓣', api: 'csp_Douban' }];
const pending = [];
const seen = new Map();
for (const site of config.sites || []) {
  if (!String(site.api || '').startsWith('csp_')) continue;
  const cls = site.api.slice(4);
  const n = (seen.get(cls) || 0) + 1;
  seen.set(cls, n);
  if (site.ext === 'vanish') continue;

  const row = {
    key: n === 1 ? cls : `${cls}#${n}`,
    name: site.name,
    api: site.api,
  };
  if (site.ext !== undefined && site.ext !== '')
    row.ext =
      typeof site.ext === 'string'
        ? site.ext
        : // org.json does not keep key order; reverse to prove order-insensitivity.
          JSON.stringify(
            Object.fromEntries(Object.entries(site.ext).reverse()),
          );
  if (missing.has(cls)) {
    pending.push({
      key: site.key,
      api: site.api,
      reason: '缺少对应的 spider 类（源包未安装或版本不匹配）',
    });
    continue;
  }
  if (site.ext === 'disabled') row.health = { disabled: true };
  if (site.ext === 'wrong') row.api = 'csp_Wrong';
  if (site.ext === 'late') setTimeout(() => rows.push(row), 2200);
  else rows.push(row);
}
const broken =
  flags.broken && rows.some((row) => row.api === `csp_${flags.broken}`);

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const send = (value) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (req.url === '/api/health')
    return send({
      ok: !broken,
      spiderJar: true,
      version: '1.5.11',
      now: Date.now(),
      uptime: Math.floor((Date.now() - started) / 1000),
    });
  if (req.url === '/api/sites/pending') return send(pending);
  if (req.url === '/api/sites') return send({ sites: rows });
  const match = req.url.match(/^\/api\/([^/]+)\/(search|detail|play)$/);
  const key = match && decodeURIComponent(match[1]);
  if (!match || !rows.some((row) => row.key === key)) {
    res.writeHead(404).end();
    return;
  }
  if (match[2] === 'search')
    return send({
      list: [{ vod_id: `${key}-1`, vod_name: `${key} ${body.wd}` }],
    });
  if (match[2] === 'detail')
    return send({
      list: [
        {
          vod_id: body.ids,
          vod_name: `${key} 详情`,
          vod_play_from: 'line',
          vod_play_url: '第1集$ep1',
        },
      ],
    });
  return send({ parse: 0, url: `http://127.0.0.1:9/${key}.m3u8`, header: {} });
});
setTimeout(() => server.listen(port, '127.0.0.1'), Number(flags.startMs || 0));
process.on('SIGTERM', () => process.exit(0));
