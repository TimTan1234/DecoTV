// DecoTV TVBox Bridge adapter for an isolated Meow apiserver (EXPERIMENTAL PoC).
//
// Maps the DecoTV /v1 contract onto Meow. Every executing call (search,
// detail, play) is checked against one eligibility rule, the approved-site
// list and the adapter identity. Nothing sensitive (token, plugin
// parameters, media addresses, headers) is ever logged.

import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { isIP } from 'node:net';

const env = process.env;
const fatal = (message) => {
  console.error(`tvbox-bridge-meow: ${message}`);
  process.exit(1);
};

const TOKEN = env.BRIDGE_TOKEN || '';
const CONFIG_ID = (env.BRIDGE_CONFIG_ID || '').trim();
const PLUGIN_SHA256 = (env.BRIDGE_PLUGIN_SHA256 || '').trim().toLowerCase();
const PLUGIN_PATH = (env.BRIDGE_PLUGIN_PATH || '').trim();
const CONFIG_PATH = (env.BRIDGE_CONFIG_PATH || '').trim();
const REVISION = Number(env.BRIDGE_REVISION || 1);
if (TOKEN.length < 16) fatal('BRIDGE_TOKEN must be set (16+ characters)');
if (!/^[\w.-]{1,64}$/.test(CONFIG_ID)) fatal('BRIDGE_CONFIG_ID must be set');
if (!/^[\da-f]{64}$/.test(PLUGIN_SHA256))
  fatal('BRIDGE_PLUGIN_SHA256 must be the SHA-256 of the reviewed plugin');
if (!PLUGIN_PATH)
  fatal('BRIDGE_PLUGIN_PATH must point to the read-only reviewed plugin file');
if (!Number.isSafeInteger(REVISION) || REVISION < 0)
  fatal('BRIDGE_REVISION must be a non-negative integer');

function hashFileSha256(filePath, maxBytes = 64 * 1024 * 1024) {
  const st = statSync(filePath);
  if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
    throw new Error('invalid-artifact-file');
  }
  const buf = readFileSync(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length)
    return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function verifyApprovedArtifacts() {
  let actualPluginSha256;
  try {
    actualPluginSha256 = hashFileSha256(PLUGIN_PATH);
  } catch {
    return { ok: false, reason: 'plugin-file-unreadable' };
  }
  if (!constantTimeHexEqual(actualPluginSha256, PLUGIN_SHA256)) {
    return { ok: false, reason: 'plugin-digest-mismatch' };
  }
  let configSha256 = '';
  if (CONFIG_PATH) {
    try {
      configSha256 = hashFileSha256(CONFIG_PATH, 4 * 1024 * 1024);
    } catch {
      return { ok: false, reason: 'config-file-unreadable' };
    }
  }
  return { ok: true, pluginSha256: actualPluginSha256, configSha256 };
}

const startupArtifacts = verifyApprovedArtifacts();
if (!startupArtifacts.ok) {
  fatal(`approved artifact verification failed (${startupArtifacts.reason})`);
}

const PORT = Number(env.PORT || 8080);
const MEOW_URL = (env.MEOW_URL || 'http://127.0.0.1:9979').replace(/\/+$/, '');
// Empty list = no plugin site may execute.
const APPROVED = new Set(
  (env.BRIDGE_APPROVED_SOURCES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

export const LIMITS = {
  requestBytes: 16 * 1024,
  upstreamBytes: 2 * 1024 * 1024,
  sniffBytes: 2048,
  items: 50,
  lines: 20,
  episodes: 2000,
  id: 512,
  title: 200,
  url: 4096,
  text: 4000,
  headers: 16,
  active: 4,
  waiting: 16,
  defaultTimeoutMs: 8000,
  maxTimeoutMs: 15000,
  identityTtlMs: 60_000,
};

// ---------------------------------------------------------------- helpers

class UpstreamError extends Error {
  constructor(code, status = 502, retryable = true) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

const clip = (value, max) =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value)
        .replace(/\p{Cc}/gu, '')
        .trim()
        .slice(0, max)
    : '';

function send(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function fail(res, status, code, stage, retryable = false) {
  send(res, status, { code, stage, retryable, requestId: res.requestId || '' });
}

function tokenMatches(header) {
  const expected = Buffer.from(`Bearer ${TOKEN}`);
  const actual = Buffer.from(String(header || ''));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function clampTimeout(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return LIMITS.defaultTimeoutMs;
  return Math.min(Math.max(Math.round(n), 1000), LIMITS.maxTimeoutMs);
}

/** Reads at most `limit` bytes; exceeding it cancels the upstream body at once. */
async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel().catch(() => undefined);
      throw new UpstreamError('upstream-too-large', 502, false);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function meowFetch(path, { method = 'GET', body, signal, timeoutMs }) {
  const response = await fetch(`${MEOW_URL}${path}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await readLimited(response, LIMITS.upstreamBytes);
  let data = null;
  try {
    data = raw.length ? JSON.parse(raw.toString('utf8')) : null;
  } catch {
    data = null;
  }
  return { status: response.status, ok: response.ok, data };
}

/** Bounded concurrency with a short queue; queued time counts toward the request timeout. */
function createLimiter(active, waiting) {
  let running = 0;
  const queue = [];
  const next = () => {
    running -= 1;
    queue.shift()?.();
  };
  return (signal) =>
    new Promise((resolve, reject) => {
      if (running < active) {
        running += 1;
        return resolve(next);
      }
      if (queue.length >= waiting)
        return reject(new UpstreamError('overloaded', 429));
      const start = () => {
        signal.removeEventListener('abort', cancel);
        running += 1;
        resolve(next);
      };
      const cancel = () => {
        const index = queue.indexOf(start);
        if (index >= 0) queue.splice(index, 1);
        reject(signal.reason);
      };
      queue.push(start);
      signal.addEventListener('abort', cancel, { once: true });
    });
}
const limit = createLimiter(LIMITS.active, LIMITS.waiting);

// ------------------------------------------------------------ eligibility

/**
 * One rule for both the registry listing and execution. Evidence comes from
 * the site definition (type, api class or file, searchable flag) first; name
 * patterns only add a reason for sites the definition cannot classify.
 */
export function classifySite(site, approved = APPROVED) {
  const api = String(site.api || '');
  const key = String(site.key || '');
  const name = String(site.name || '');
  const lowerApi = api.toLowerCase();
  if (/\.js(?:$|[?#])/.test(lowerApi) || /drpy|\.js$/i.test(key))
    return { code: 'missing-js-runtime', reason: 'JS 站点缺少独立运行时' };
  if (/\.py(?:$|[?#])/.test(lowerApi))
    return {
      code: 'missing-runtime',
      reason: 'Python 等其他运行时站点暂不支持',
    };
  if (/^csp_(?:push|.*push)/i.test(api) || /推送/.test(name))
    return { code: 'push', reason: '推送类辅助站点不可播' };
  if (
    /^csp_.*(?:ali|quark|uc|pan|yun|115|thunder|xunlei|magnet)/i.test(api) ||
    /网盘|云盘|盘搜|磁力/.test(name)
  )
    return { code: 'netdisk', reason: '网盘或磁力类站点暂不支持' };
  if (/直播|虎牙|斗鱼|看球|回放/.test(name) || /live/i.test(api))
    return { code: 'live', reason: '直播或回放类站点不在点播范围' };
  // Name-only hints for plugins whose class names do not reveal their kind.
  if (/夸父|嘟嘟|优汐|抠抠|玩偶|聚剧|四盘/.test(name))
    return { code: 'netdisk', reason: '网盘或磁力类站点暂不支持' };
  if (/音乐|小说|急救|教学|课堂|教育|启蒙|短视|MV|片单|修复/.test(name))
    return { code: 'not-vod', reason: '非影视点播辅助站点' };
  if (!(Number(site.type) === 3 && /^csp_\w+$/.test(api)))
    return {
      code: 'unsupported-type',
      reason: '仅支持已审阅插件中的 csp_* 点播站点',
    };
  if (!approved.has(key))
    return { code: 'not-approved', reason: '未列入批准清单' };
  return undefined;
}

const searchable = (site) =>
  site.searchable === undefined || Number(site.searchable) !== 0;

// --------------------------------------------------------------- identity

let registry; // { at, identity, sites: Map }
let registryPending;

/**
 * Identity = SHA-256 over configId, revision label, the reviewed plugin
 * digest, the Meow version, the full site definitions and the approved list.
 * Any change to the plugin, subscription or approvals changes it, which
 * invalidates DecoTV approvals until an owner reviews again.
 */
export function computeIdentity({
  meowVersion,
  sites,
  approved = APPROVED,
  pluginSha256 = startupArtifacts.pluginSha256,
  configSha256 = startupArtifacts.configSha256,
}) {
  const canonical = sites
    .map((site) => [
      String(site.key || ''),
      String(site.name || ''),
      Number(site.type),
      String(site.api || ''),
      site.searchable === undefined ? 1 : Number(site.searchable),
      createHash('sha256')
        .update(JSON.stringify(site.ext ?? null))
        .digest('hex'),
      String(site.jar || ''),
    ])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return `sha256:${createHash('sha256')
    .update(
      JSON.stringify([
        'decotv-bridge-identity-v2',
        CONFIG_ID,
        REVISION,
        pluginSha256,
        configSha256,
        String(meowVersion || ''),
        canonical,
        [...approved].sort(),
      ]),
    )
    .digest('hex')}`;
}

async function loadRegistry(signal) {
  if (registry && Date.now() - registry.at < LIMITS.identityTtlMs)
    return registry;
  registryPending ??= (async () => {
    const artifacts = verifyApprovedArtifacts();
    const [health, list] = await Promise.all([
      meowFetch('/api/health', { signal, timeoutMs: 3000 }),
      meowFetch('/api/sites', { signal, timeoutMs: 5000 }),
    ]);
    if (!list.ok || !Array.isArray(list.data?.sites))
      throw new UpstreamError('upstream-error');
    // If Meow reports a runtime spiderJarSha256, verify it matches the
    // read-only approved file digest as well.
    const reportedSha =
      typeof health.data?.spiderJarSha256 === 'string'
        ? health.data.spiderJarSha256.trim().toLowerCase()
        : '';
    const runtimeDigestMatches =
      !reportedSha ||
      (artifacts.ok && constantTimeHexEqual(reportedSha, artifacts.pluginSha256));
    const pluginVerified = Boolean(artifacts.ok && runtimeDigestMatches);
    const sites = list.data.sites
      .filter((site) => site && typeof site === 'object')
      .slice(0, 1000);
    registry = {
      at: Date.now(),
      ready: Boolean(
        pluginVerified && health.ok && health.data?.ok && health.data?.spiderJar,
      ),
      pluginVerified,
      pluginError: !artifacts.ok
        ? artifacts.reason
        : !runtimeDigestMatches
          ? 'runtime-plugin-digest-mismatch'
          : undefined,
      version: clip(health.data?.version, 32) || 'unknown',
      identity: pluginVerified
        ? computeIdentity({
            meowVersion: health.data?.version,
            sites,
            pluginSha256: artifacts.pluginSha256,
            configSha256: artifacts.configSha256,
          })
        : '',
      sites: new Map(sites.map((site) => [String(site.key || ''), site])),
    };
    return registry;
  })().finally(() => {
    registryPending = undefined;
  });
  return registryPending;
}

// ---------------------------------------------------------------- mapping

// Some plugins omit vod_name in detailContent; remember search metadata bound
// to (identity, sourceId, videoId) so detail can be backfilled safely without
// leaking across sites or plugin upgrades. Bounded, never logged.
const recentMeta = new Map();
function rememberMeta(identity, sourceId, item) {
  const key = `${identity}\0${sourceId}\0${item.videoId}`;
  recentMeta.delete(key);
  recentMeta.set(key, item);
  if (recentMeta.size > 1000) recentMeta.delete(recentMeta.keys().next().value);
}

function parseDetailLines(vod) {
  const flags = String(vod.vod_play_from || '')
    .split('$$$')
    .map((s) => s.trim());
  const groups = String(vod.vod_play_url || '').split('$$$');
  const lines = [];
  for (let i = 0; i < groups.length && lines.length < LIMITS.lines; i++) {
    const group = groups[i];
    if (!group) continue;
    const lineId = clip(flags[i] || `line-${i + 1}`, 120);
    const episodes = [];
    const parts = group.split('#');
    for (
      let j = 0;
      j < parts.length && episodes.length < LIMITS.episodes;
      j++
    ) {
      const part = parts[j].trim();
      if (!part) continue;
      const sep = part.indexOf('$');
      const title = sep >= 0 ? clip(part.slice(0, sep), 80) : '';
      const episodeId = (sep >= 0 ? part.slice(sep + 1) : part).trim();
      if (!episodeId || episodeId.length > LIMITS.id) continue;
      episodes.push({
        episodeId,
        title: title || `第 ${j + 1} 集`,
        order: j + 1,
      });
    }
    if (episodes.length > 0) lines.push({ lineId, name: lineId, episodes });
  }
  return lines;
}

const CREDENTIAL_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
]);

/**
 * Normalises Meow's `header` (object or JSON string). Credentials are a
 * structured refusal; other headers are forwarded so DecoTV decides whether
 * it can honour them instead of the adapter silently dropping them.
 */
export function normalizeHeaders(raw) {
  let value = raw;
  if (typeof value === 'string') {
    if (!value.trim()) return {};
    try {
      value = JSON.parse(value);
    } catch {
      throw new UpstreamError('unsupported-headers', 422, false);
    }
  }
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value))
    throw new UpstreamError('unsupported-headers', 422, false);
  const entries = Object.entries(value);
  if (entries.length > LIMITS.headers)
    throw new UpstreamError('unsupported-headers', 422, false);
  const headers = {};
  for (const [name, item] of entries) {
    if (!/^[!#$%&'*+.^\w`|~-]{1,64}$/.test(name) || typeof item !== 'string')
      throw new UpstreamError('unsupported-headers', 422, false);
    if (CREDENTIAL_HEADERS.has(name.toLowerCase()))
      throw new UpstreamError('unsupported-headers', 422, false);
    headers[name] = item.slice(0, 2048);
  }
  return headers;
}

const FILE_EXT = /\.(?:mp4|m4v|mkv|webm|flv|mov)(?:$|[?#])/i;
const HLS_EXT = /\.m3u8(?:$|[?#])|\/m3u8(?:$|[/?#])/i;
const BROWSER_UA = /^Mozilla\/5\.0 \(/;
const MAX_SNIFF_REDIRECTS = 3;
const SNIFF_TIMEOUT_MS = 3000;

function isPrivateAddress(address) {
  const host = String(address || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (!host.includes(':')) return false;
  const mapped = host.match(/^::ffff:(.+)$/);
  if (mapped) {
    if (mapped[1].includes('.')) return isPrivateAddress(mapped[1]);
    const parts = mapped[1].split(':').map((h) => parseInt(h, 16));
    if (parts.length === 2 && parts.every((n) => Number.isFinite(n))) {
      return isPrivateAddress(
        `${parts[0] >> 8}.${parts[0] & 255}.${parts[1] >> 8}.${parts[1] & 255}`,
      );
    }
    return true;
  }
  if (host.startsWith('::')) return true;
  const first = parseInt(host.split(':')[0], 16);
  if (!Number.isFinite(first)) return true;
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 ||
    (first & 0xff00) === 0xff00
  );
}

/**
 * Validates that a media URL is a public http(s) target without credentials,
 * loopback/private IP literals, internal hostnames, or DNS answers resolving
 * to private/non-public addresses.
 */
async function validatePublicMediaUrl(rawUrl, { resolveDns = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateAddress(host)
  ) {
    return null;
  }
  if (resolveDns && isIP(host) === 0) {
    try {
      const records = await dnsLookup(host, { all: true });
      if (
        !records.length ||
        records.some((record) => isPrivateAddress(record.address))
      ) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return parsed;
}

function buildSafeSniffHeaders(headers, sameOrigin) {
  const out = { range: `bytes=0-${LIMITS.sniffBytes - 1}` };
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (lower === 'referer' && sameOrigin && /^https?:\/\//i.test(value)) {
      out.referer = value;
    } else if (lower === 'user-agent' && BROWSER_UA.test(value)) {
      out['user-agent'] = value;
    }
  }
  return out;
}

async function readAtMostBytes(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let length = 0;
  try {
    while (length < limit) {
      const { value, done } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, limit - length);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      length += take;
      if (length >= limit) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

/**
 * Decides hls vs file; extensionless addresses are sniffed with strict
 * public-target validation before each hop, bounded redirects, safe header
 * allow-list (stripped on cross-origin redirect), bounded bytes and timeout.
 */
async function mediaType(url, headers, signal) {
  if (HLS_EXT.test(url)) return 'hls';
  if (FILE_EXT.test(url)) return 'file';
  const sniffSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(SNIFF_TIMEOUT_MS),
  ]);
  try {
    let current = await validatePublicMediaUrl(url, { resolveDns: true });
    if (!current) return null;
    const initialOrigin = current.origin;
    for (let hop = 0; hop <= MAX_SNIFF_REDIRECTS; hop += 1) {
      const response = await fetch(current.toString(), {
        redirect: 'manual',
        signal: sniffSignal,
        headers: buildSafeSniffHeaders(
          headers,
          current.origin === initialOrigin,
        ),
      });
      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers.get('location')
      ) {
        await response.body?.cancel().catch(() => undefined);
        if (hop >= MAX_SNIFF_REDIRECTS) return null;
        const nextUrl = new URL(
          response.headers.get('location'),
          current,
        ).toString();
        current = await validatePublicMediaUrl(nextUrl, { resolveDns: true });
        if (!current) return null;
        continue;
      }
      const type = String(response.headers.get('content-type') || '');
      const head = response.ok
        ? (await readAtMostBytes(response, LIMITS.sniffBytes)).toString('utf8')
        : '';
      if (!response.ok) await response.body?.cancel().catch(() => undefined);
      if (/mpegurl/i.test(type) || head.trimStart().startsWith('#EXTM3U'))
        return 'hls';
      if (/^video\//i.test(type)) return 'file';
      return null;
    }
  } catch (error) {
    if (signal.aborted) throw error;
  }
  return null;
}

// ----------------------------------------------------------------- server

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > LIMITS.requestBytes) {
      req.destroy();
      throw new UpstreamError('body-too-large', 413, false);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function handle(req, res, signal) {
  const url = new URL(req.url || '/', 'http://bridge');

  if (req.method === 'GET' && url.pathname === '/v1/health') {
    const current = await loadRegistry(signal).catch(() => null);
    return send(res, 200, {
      ready: Boolean(current?.ready),
      pluginVerified: Boolean(current?.pluginVerified),
      version: `meow-${current?.version || 'unknown'}`,
      capabilities: ['search', 'detail', 'play'],
      ...(current?.ready
        ? {}
        : { error: current?.pluginError || 'spider-not-ready' }),
    });
  }

  if (req.method === 'GET' && url.pathname === '/v1/sources') {
    if (url.searchParams.get('configId') !== CONFIG_ID)
      return fail(res, 403, 'config-not-approved', 'sources');
    const current = await loadRegistry(signal);
    if (!current.pluginVerified)
      return fail(
        res,
        409,
        current.pluginError || 'plugin-digest-mismatch',
        'sources',
      );
    const sources = [];
    for (const [key, site] of current.sites) {
      if (!key || key === 'Douban') continue;
      const verdict = classifySite(site);
      sources.push({
        sourceId: key,
        name: clip(site.name || key, 80),
        capabilities: { search: searchable(site), detail: true, play: true },
        ...(verdict
          ? { unavailableReason: verdict.reason, reasonCode: verdict.code }
          : !searchable(site)
            ? { unavailableReason: '站点声明禁止搜索', reasonCode: 'no-search' }
            : {}),
      });
      if (sources.length >= 500) break;
    }
    return send(res, 200, {
      configId: CONFIG_ID,
      revision: REVISION,
      identity: current.identity,
      pluginVerified: true,
      sources,
    });
  }

  if (req.method !== 'POST') return fail(res, 404, 'not-found', 'route');
  const stage = url.pathname.replace(/^\/v1\//, '');
  if (!['search', 'detail', 'play'].includes(stage))
    return fail(res, 404, 'not-found', 'route');

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    return fail(res, 400, 'bad-request', stage);
  }
  if (!body || typeof body !== 'object')
    return fail(res, 400, 'bad-request', stage);
  const timeoutMs = clampTimeout(body.timeoutMs);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

  // Identity, actual plugin artifact digest and approval are checked on every executing call.
  const current = await loadRegistry(deadline);
  if (!current.pluginVerified)
    return fail(
      res,
      409,
      current.pluginError || 'plugin-digest-mismatch',
      stage,
    );
  if (body.configId !== CONFIG_ID || body.revision !== REVISION)
    return fail(res, 409, 'revision-mismatch', stage);
  if (body.identity !== current.identity)
    return fail(res, 409, 'identity-mismatch', stage);
  const sourceId = clip(body.sourceId, 256);
  const site = current.sites.get(sourceId);
  if (!site || classifySite(site))
    return fail(res, 403, 'source-not-approved', stage);
  if (stage === 'search' && !searchable(site))
    return fail(res, 403, 'search-disabled', stage);

  const release = await limit(deadline);
  try {
    const encSite = encodeURIComponent(sourceId);
    if (stage === 'search') {
      const sr = await meowFetch(`/api/${encSite}/search`, {
        method: 'POST',
        body: { wd: clip(body.query, 100), pg: Number(body.page) || 1 },
        signal: deadline,
        timeoutMs,
      });
      if (!sr.ok) return fail(res, 502, 'upstream-error', stage, true);
      const list = Array.isArray(sr.data?.list) ? sr.data.list : [];
      const items = [];
      for (const item of list) {
        if (items.length >= LIMITS.items) break;
        const videoId = clip(item?.vod_id, LIMITS.id + 1);
        const title = clip(item?.vod_name, LIMITS.title);
        if (!videoId || videoId.length > LIMITS.id || !title) continue;
        const mapped = {
          videoId,
          title,
          year: clip(item.vod_year, 16),
          poster: clip(item.vod_pic, 2048),
          remarks: clip(item.vod_remarks, 120),
        };
        rememberMeta(current.identity, sourceId, mapped);
        items.push(mapped);
      }
      return send(res, 200, { items, nextPage: null });
    }

    if (stage === 'detail') {
      const videoId = clip(body.videoId, LIMITS.id);
      const dr = await meowFetch(`/api/${encSite}/detail`, {
        method: 'POST',
        body: { ids: videoId },
        signal: deadline,
        timeoutMs,
      });
      if (!dr.ok) return fail(res, 502, 'upstream-error', stage, true);
      const vod = Array.isArray(dr.data?.list) ? dr.data.list[0] : null;
      if (!vod || typeof vod !== 'object')
        return fail(res, 404, 'not-found', stage);
      const meta = recentMeta.get(`${current.identity}\0${sourceId}\0${videoId}`);
      const detailTitle = clip(vod.vod_name, LIMITS.title);
      const resolvedVideo = {
        videoId,
        title: detailTitle || meta?.title || '',
        year: clip(vod.vod_year, 16) || meta?.year || '',
        poster: clip(vod.vod_pic, 2048) || meta?.poster || '',
        remarks: clip(vod.vod_remarks, 120) || meta?.remarks || '',
        typeName: clip(vod.type_name, 60),
        description: clip(vod.vod_content, LIMITS.text),
      };
      if (detailTitle) rememberMeta(current.identity, sourceId, resolvedVideo);
      return send(res, 200, {
        video: resolvedVideo,
        lines: parseDetailLines(vod),
      });
    }

    const pr = await meowFetch(`/api/${encSite}/play`, {
      method: 'POST',
      body: {
        flag: clip(body.lineId, 120),
        id: clip(body.episodeId, LIMITS.id),
      },
      signal: deadline,
      timeoutMs,
    });
    if (!pr.ok) return fail(res, 502, 'upstream-error', stage, true);
    const data = pr.data || {};
    const mediaUrl = typeof data.url === 'string' ? data.url.trim() : '';
    // parse=1 / jx=1 need a web parser; anything but a public http(s) direct
    // address is not playable media.
    if (Number(data.parse || 0) === 1 || Number(data.jx || 0) === 1)
      return fail(res, 422, 'unsupported-media', stage);
    if (
      !mediaUrl ||
      mediaUrl.length > LIMITS.url ||
      !(await validatePublicMediaUrl(mediaUrl))
    )
      return fail(res, 422, 'unsupported-media', stage);
    const headers = normalizeHeaders(data.header);
    const type = await mediaType(mediaUrl, headers, deadline);
    if (!type) return fail(res, 422, 'unsupported-media', stage);
    return send(res, 200, { type, url: mediaUrl, headers, expiresAt: null });
  } finally {
    release();
  }
}

export function createServer() {
  return http.createServer(async (req, res) => {
    res.requestId = clip(req.headers['x-request-id'], 64);
    if (!tokenMatches(req.headers.authorization))
      return fail(res, 401, 'unauthorized', 'auth');
    // Client cancellation propagates to Meow and the media sniff.
    const client = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) client.abort(new Error('client-disconnected'));
    });
    try {
      await handle(req, res, client.signal);
    } catch (error) {
      if (client.signal.aborted) return;
      if (error instanceof UpstreamError)
        return fail(res, error.status, error.code, 'upstream', error.retryable);
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError')
        return fail(res, 504, 'timeout', 'upstream', true);
      return fail(res, 502, 'upstream-error', 'upstream', true);
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createServer().listen(PORT, '0.0.0.0', () => {
    console.log(
      `tvbox-bridge-meow (experimental) listening on :${PORT}; approved sites: ${APPROVED.size}`,
    );
  });
}
