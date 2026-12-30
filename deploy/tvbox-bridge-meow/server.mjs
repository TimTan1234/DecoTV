// DecoTV TVBox Bridge adapter for an isolated Meow apiserver (EXPERIMENTAL PoC).
//
// Maps the DecoTV /v1 contract onto Meow. Every executing call (search,
// detail, play) is checked against one eligibility rule, the approved-site
// list and the adapter identity. Nothing sensitive (token, plugin
// parameters, media addresses, headers) is ever logged.

import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';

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
const CONFIG_SHA256 = (env.BRIDGE_CONFIG_SHA256 || '').trim().toLowerCase();
const STATE_DIR_SET = Boolean((env.BRIDGE_STATE_DIR || '').trim());
if (CONFIG_SHA256 && (!CONFIG_PATH || !/^[a-f0-9]{64}$/.test(CONFIG_SHA256)))
  fatal('BRIDGE_CONFIG_SHA256 requires a valid digest and BRIDGE_CONFIG_PATH');
const REVISION = Number(env.BRIDGE_REVISION || 1);
if (TOKEN.length < 16) fatal('BRIDGE_TOKEN must be set (16+ characters)');
if (!/^[\w.-]{1,64}$/.test(CONFIG_ID)) fatal('BRIDGE_CONFIG_ID must be set');
if (!/^[\da-f]{64}$/.test(PLUGIN_SHA256))
  fatal('BRIDGE_PLUGIN_SHA256 must be the SHA-256 of the reviewed plugin');
if (!PLUGIN_PATH)
  fatal('BRIDGE_PLUGIN_PATH must point to the read-only reviewed plugin file');
if (!Number.isSafeInteger(REVISION) || REVISION < 0)
  fatal('BRIDGE_REVISION must be a non-negative integer');

function readArtifact(filePath, maxBytes = 64 * 1024 * 1024) {
  const st = statSync(filePath);
  if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
    throw new Error('invalid-artifact-file');
  }
  return readFileSync(filePath);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length)
    return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function verifyApprovedArtifacts() {
  let actualPluginSha256;
  let pluginMd5;
  try {
    const plugin = readArtifact(PLUGIN_PATH);
    actualPluginSha256 = sha256(plugin);
    // Subscriptions declare their spider as `url;md5;<hex>`; this lets DecoTV
    // match a subscription to the reviewed local plugin without downloading.
    pluginMd5 = createHash('md5').update(plugin).digest('hex');
  } catch {
    return { ok: false, reason: 'plugin-file-unreadable' };
  }
  if (!constantTimeHexEqual(actualPluginSha256, PLUGIN_SHA256)) {
    return { ok: false, reason: 'plugin-digest-mismatch' };
  }
  let configSha256 = '';
  let reviewedSite;
  if (CONFIG_PATH) {
    try {
      const bytes = readArtifact(CONFIG_PATH, 4 * 1024 * 1024);
      configSha256 = sha256(bytes);
      if (CONFIG_SHA256) {
        if (!constantTimeHexEqual(configSha256, CONFIG_SHA256))
          return { ok: false, reason: 'config-digest-mismatch' };
        const config = JSON.parse(bytes.toString('utf8'));
        const site = config?.sites?.[0];
        if (
          !Array.isArray(config?.sites) ||
          config.sites.length !== 1 ||
          config.spider !== PLUGIN_PATH ||
          !site ||
          Object.hasOwn(site, 'jar') ||
          typeof site.key !== 'string' ||
          !site.key.trim() ||
          typeof site.name !== 'string' ||
          !site.name.trim() ||
          typeof site.api !== 'string' ||
          !/^csp_\w+$/.test(site.api) ||
          ![3, '3'].includes(site.type) ||
          ![undefined, 0, 1, '0', '1'].includes(site.searchable)
        )
          return { ok: false, reason: 'invalid-single-site-config' };
        reviewedSite = site;
      }
    } catch (error) {
      // A fresh managed installation has no operator-pinned config file.
      if (!(error?.code === 'ENOENT' && !CONFIG_SHA256 && STATE_DIR_SET))
        return { ok: false, reason: 'config-file-unreadable' };
    }
  }
  return {
    ok: true,
    pluginSha256: actualPluginSha256,
    pluginMd5,
    configSha256,
    reviewedSite,
  };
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

// Keep the v1 error code. Only return a fixed category, never the upstream
// response, URL, credential headers, or parser arguments.
function unsupportedMedia(res, reason) {
  return send(res, 422, {
    code: 'unsupported-media', stage: 'play', retryable: false,
    requestId: res.requestId || '', reason,
  });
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

const REVIEWED = Symbol('reviewed site');
const PROBLEM = Symbol('managed registration problem');

// ------------------------------------------------------------ eligibility

/**
 * One rule for both the registry listing and execution. Evidence comes from
 * the site definition (type, api class or file, searchable flag) first; name
 * patterns only add a reason for sites the definition cannot classify.
 */
export function classifySite(site, approved = APPROVED) {
  if (site[PROBLEM]) return site[PROBLEM];
  if (site[REVIEWED]) {
    const verdict = classifyDefinition(site[REVIEWED]);
    if (verdict) return verdict;
  }
  const verdict = classifyDefinition(site);
  if (verdict) return verdict;
  if (!approved.has(site.key))
    return { code: 'not-approved', reason: '未列入批准清单' };
  return undefined;
}

function classifyDefinition(site) {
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
  if (!([3, '3'].includes(site.type) && /^csp_\w+$/.test(api)))
    return {
      code: 'unsupported-type',
      reason: '仅支持已审阅插件中的 csp_* 点播站点',
    };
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
  revision = REVISION,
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
        revision,
        pluginSha256,
        configSha256,
        String(meowVersion || ''),
        canonical,
        [...approved].sort(),
      ]),
    )
    .digest('hex')}`;
}

// Meow 20bd82b registers the first csp_* instance by class name.
// Never infer a type from a name, a prefix alone, or a partial registry.
export function reconcileSites(rows, reviewed) {
  if (!reviewed)
    return rows.filter((row) => row && typeof row === 'object').slice(0, 1000);
  const mismatch = () => {
    throw new UpstreamError('site-contract-mismatch', 409, false);
  };
  const candidates = rows.filter(
    (row) => !(row?.key === 'Douban' && row.api === 'csp_Douban'),
  );
  const row = candidates[0];
  const key = reviewed.api.slice(4);
  if (
    candidates.length !== 1 ||
    rows.length > 2 ||
    !row ||
    row.key !== key ||
    row.api !== reviewed.api ||
    !sameExt(row.ext, reviewed.ext) ||
    key === 'Douban' ||
    typeof row.name !== 'string' ||
    !row.name.trim() ||
    (Object.hasOwn(row, 'type') && ![3, '3'].includes(row.type)) ||
    ![undefined, 0, 1, '0', '1'].includes(row.searchable) ||
    row.jar !== undefined ||
    row.pending ||
    row.health?.disabled ||
    row.health?.unsupported
  )
    mismatch();
  return [
    {
      ...row,
      type: reviewed.type,
      searchable: searchable(row) && searchable(reviewed) ? 1 : 0,
      [REVIEWED]: reviewed,
    },
  ];
}

// ---------------------------------------------------------- managed mode
//
// With BRIDGE_STATE_DIR set, DecoTV can submit the plugin sites an owner
// confirmed from a subscription. The adapter turns them into a Meow
// config.sites.json bound to the reviewed local plugin, stores it as an
// immutable version named by its SHA-256, selects it in "launch" (the Meow
// container's launcher restarts Meow with it) and accepts it only after the
// runtime registry matches the manifest one to one. Otherwise the previous
// selection is restored. active.json survives restarts; without it the legacy
// (operator-pinned) behaviour above applies unchanged.

const STATE_DIR = (env.BRIDGE_STATE_DIR || '').trim();
const APPLY_TIMEOUT_MS = Math.min(
  Math.max(Number(env.BRIDGE_APPLY_TIMEOUT_MS) || 240_000, 5_000),
  900_000,
);
const APPLY_POLL_MS = Math.min(
  Math.max(Number(env.BRIDGE_APPLY_POLL_MS) || 2000, 50),
  10_000,
);
export const MANAGED_LIMITS = {
  sites: 100,
  requestBytes: 512 * 1024,
  ext: 16 * 1024,
  key: 160,
  name: 80,
};
const HEX64 = /^[a-f0-9]{64}$/;
const versionPath = (digest) => join(STATE_DIR, 'versions', `${digest}.json`);

function writeAtomic(file, text) {
  writeFileSync(`${file}.tmp`, text, { mode: 0o644 });
  renameSync(`${file}.tmp`, file);
}

function readLaunch() {
  try {
    return readFileSync(join(STATE_DIR, 'launch'), 'utf8').trim();
  } catch {
    return undefined;
  }
}

function writeLaunch(digest) {
  if (readLaunch() !== digest) writeAtomic(join(STATE_DIR, 'launch'), digest);
}

function validManifestEntry(entry) {
  return (
    entry &&
    typeof entry.sourceId === 'string' &&
    typeof entry.upstreamKey === 'string' &&
    typeof entry.name === 'string' &&
    typeof entry.api === 'string' &&
    /^csp_\w{1,64}$/.test(entry.api) &&
    entry.sourceId === entry.api.slice(4) &&
    typeof entry.searchable === 'boolean'
  );
}

/** The applied version, or null (legacy mode) when absent or not verifiable. */
export function readManaged() {
  if (!STATE_DIR) return null;
  try {
    const state = JSON.parse(
      readFileSync(join(STATE_DIR, 'active.json'), 'utf8'),
    );
    if (
      !Number.isSafeInteger(state?.revision) ||
      state.revision < 0 ||
      !HEX64.test(state.digest) ||
      !HEX64.test(state.fingerprint) ||
      !Array.isArray(state.sites) ||
      !state.sites.every(validManifestEntry) ||
      new Set(state.sites.map((s) => s.sourceId)).size !== state.sites.length ||
      sha256(Buffer.from(managedConfigText(state.sites))) !== state.digest
    )
      return null;
    if (sha256(readFileSync(versionPath(state.digest))) !== state.digest)
      return null;
    return state;
  } catch {
    return null;
  }
}

/** Canonical JSON text with sorted keys, used to compare ext values. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

/** Meow echoes ext as text; object ext comes back as JSON with any key order. */
export function sameExt(runtime, configured) {
  if (configured === undefined || configured === '')
    return runtime === undefined || runtime === null || runtime === '';
  if (typeof configured === 'string') return runtime === configured;
  if (typeof runtime !== 'string') return false;
  try {
    return canonical(JSON.parse(runtime)) === canonical(configured);
  } catch {
    return false;
  }
}

const skip = (code, reason) => ({ status: 'skip', code, reason });

/**
 * One verdict per requested plugin site. Only sites of the reviewed local
 * plugin (matching declared MD5), type 3, a plain csp_ class, no site JAR and
 * a unique class instance are accepted. Meow numbers repeated classes as
 * Class#2..n by position; that binding is never trusted, so a class that
 * appears with different ext values is skipped entirely.
 */
export function planSites(input, pluginMd5 = startupArtifacts.pluginMd5) {
  const rows = Array.isArray(input) ? input.slice(0, MANAGED_LIMITS.sites) : [];
  const plans = rows.map((raw) => {
    const site = raw && typeof raw === 'object' ? raw : {};
    const upstreamKey = clip(site.upstreamKey, MANAGED_LIMITS.key + 1);
    const name = clip(site.name, MANAGED_LIMITS.name) || upstreamKey;
    const api = typeof site.api === 'string' ? site.api.trim() : '';
    const ext = site.ext ?? '';
    const base = { upstreamKey, name };
    if (!upstreamKey || upstreamKey.length > MANAGED_LIMITS.key)
      return { ...base, ...skip('invalid', '站点 key 无效') };
    const verdict = classifyDefinition({
      key: upstreamKey,
      name,
      api,
      type: site.type,
    });
    if (verdict) return { ...base, ...skip(verdict.code, verdict.reason) };
    if (
      ![undefined, 1, '1', true].includes(site.searchable) ||
      site.health?.disabled ||
      site.health?.unsupported
    )
      return { ...base, ...skip('no-search', '站点禁用或禁止搜索') };
    if (!/^csp_\w{1,64}$/.test(api) || api === 'csp_Douban')
      return { ...base, ...skip('invalid', '无法绑定插件类') };
    if (site.jar)
      return {
        ...base,
        ...skip('site-jar', '站点自带独立 JAR，未经审阅，不会执行'),
      };
    const extText = typeof ext === 'string' ? ext : JSON.stringify(ext);
    if (
      !(typeof ext === 'string' || (ext && typeof ext === 'object')) ||
      Array.isArray(ext) ||
      extText.length > MANAGED_LIMITS.ext
    )
      return { ...base, ...skip('invalid-ext', '站点参数格式无效或过大') };
    const md5 = String(site.pluginMd5 || '').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(md5))
      return {
        ...base,
        ...skip(
          'plugin-unknown',
          '订阅未声明插件校验值，无法确认与已批准插件一致',
        ),
      };
    if (md5 !== pluginMd5)
      return {
        ...base,
        ...skip(
          'plugin-mismatch',
          '订阅使用的插件与已批准插件不同，需要重新确认插件',
        ),
      };
    return {
      ...base,
      status: 'ok',
      sourceId: api.slice(4),
      api,
      ext,
      searchable: searchable(site),
    };
  });
  const classes = new Map();
  for (const plan of plans) {
    if (plan.status !== 'ok') continue;
    const group = classes.get(plan.api) || [];
    group.push(plan);
    classes.set(plan.api, group);
  }
  for (const group of classes.values()) {
    if (group.length < 2) continue;
    const distinct = new Set(group.map((plan) => canonical(plan.ext)));
    group.forEach((plan, index) => {
      if (distinct.size > 1)
        Object.assign(
          plan,
          skip(
            'class-conflict',
            '同一插件类有多个不同参数实例，无法可靠区分，已跳过',
          ),
        );
      else if (index > 0)
        Object.assign(plan, skip('duplicate', '与同订阅中的另一站点完全重复'));
    });
  }
  return plans;
}

/** Bytes of the Meow configuration for a manifest; deterministic. */
export function managedConfigText(manifest) {
  return JSON.stringify({
    spider: PLUGIN_PATH,
    sites: manifest.map((entry) => ({
      key: entry.upstreamKey,
      name: entry.name,
      type: 3,
      api: entry.api,
      searchable: entry.searchable ? 1 : 0,
      quickSearch: entry.searchable ? 1 : 0,
      filterable: 1,
      ...(entry.ext !== '' && { ext: entry.ext }),
    })),
  });
}

/**
 * Strict one-to-one match between the manifest and Meow's registry. An
 * unexpected or duplicated runtime site rejects the whole version (Meow is
 * not running it). Conflicting definitions fail closed. Missing rows are
 * not evidence of a missing class until Meow explicitly confirms it.
 */
export function reconcileManaged(rows, manifest) {
  const mismatch = () => {
    throw new UpstreamError('site-contract-mismatch', 409, false);
  };
  const byKey = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.key !== 'string')
      mismatch();
    if (byKey.has(row.key)) mismatch();
    byKey.set(row.key, row);
  }
  const expected = new Set(manifest.map((entry) => entry.sourceId));
  if (expected.size !== manifest.length) mismatch();
  for (const [key, row] of byKey)
    if (!(key === 'Douban' && row.api === 'csp_Douban') && !expected.has(key))
      mismatch();
  return manifest.map((entry) => {
    const row = byKey.get(entry.sourceId);
    let problem;
    if (!row)
      problem = {
        code: 'runtime-missing',
        reason: '插件运行时未注册该站点（插件可能不包含此站点）',
      };
    else if (
      row.api !== entry.api ||
      !sameExt(row.ext, entry.ext) ||
      typeof row.name !== 'string' ||
      (Object.hasOwn(row, 'type') && ![3, '3'].includes(row.type)) ||
      row.jar !== undefined ||
      ![undefined, 0, 1, '0', '1'].includes(row.searchable)
    )
      mismatch();
    else if (row.pending)
      problem = { code: 'pending', reason: '运行时尚未就绪' };
    else if (row.health?.unsupported)
      problem = { code: 'unsupported', reason: '插件运行时明确不支持该站点' };
    else if (row.health?.disabled || !entry.searchable || !searchable(row))
      problem = { code: 'disabled', reason: '运行时禁用或禁止搜索' };
    const reviewed = {
      key: entry.upstreamKey,
      name: entry.name,
      api: entry.api,
      type: 3,
      searchable: entry.searchable ? 1 : 0,
    };
    return {
      key: entry.sourceId,
      name: entry.name,
      api: entry.api,
      type: 3,
      ext: entry.ext,
      upstreamKey: entry.upstreamKey,
      searchable: entry.searchable && (!row || searchable(row)) ? 1 : 0,
      [REVIEWED]: reviewed,
      ...(problem && { [PROBLEM]: problem }),
    };
  });
}

let applying = null; // { startedAt } while a version is being switched
let lastApply = null; // { at, ok, code, rolledBack }

async function fetchRuntime(signal) {
  const [health, list] = await Promise.all([
    meowFetch('/api/health', { signal, timeoutMs: 3000 }),
    meowFetch('/api/sites', { signal, timeoutMs: 5000 }),
  ]);
  if (!list.ok || !Array.isArray(list.data?.sites))
    throw new UpstreamError('upstream-error');
  return { health, rows: list.data.sites };
}

function installed() {
  try {
    return readArtifact(join(env.BRIDGE_ACK_DIR, 'installed'), 128).toString();
  } catch {
    return '';
  }
}

async function loadRegistry(signal) {
  if (applying) throw new UpstreamError('applying', 503, true);
  if (
    !STATE_DIR &&
    !CONFIG_SHA256 &&
    registry &&
    Date.now() - registry.at < LIMITS.identityTtlMs
  )
    return registry;
  registryPending ??= (async () => {
    const artifacts = verifyApprovedArtifacts();
    const managed = readManaged();
    const { health, rows } = await fetchRuntime(signal);
    if (
      STATE_DIR &&
      (applying ||
        installed() !== (managed?.digest || 'legacy') ||
        !health.ok ||
        !health.data?.ok ||
        !health.data?.spiderJar)
    )
      throw new UpstreamError('not-ready', 503, true);
    // If Meow reports a runtime spiderJarSha256, verify it matches the
    // read-only approved file digest as well.
    const reportedSha =
      typeof health.data?.spiderJarSha256 === 'string'
        ? health.data.spiderJarSha256.trim().toLowerCase()
        : '';
    const runtimeDigestMatches =
      !reportedSha ||
      (artifacts.ok &&
        constantTimeHexEqual(reportedSha, artifacts.pluginSha256));
    const pluginVerified = Boolean(artifacts.ok && runtimeDigestMatches);
    const sites = !pluginVerified
      ? []
      : managed
        ? reconcileManaged(rows, managed.sites)
        : reconcileSites(rows, artifacts.reviewedSite);
    if (managed)
      for (const site of sites) {
        if (
          site[PROBLEM]?.code === 'runtime-missing' &&
          managed.missing?.includes(site.key)
        )
          site[PROBLEM] = {
            code: 'class-missing',
            reason: '本地插件缺少该站点类',
          };
      }
    const approved = managed
      ? new Set(sites.filter((site) => !site[PROBLEM]).map((site) => site.key))
      : APPROVED;
    const revision = managed ? managed.revision : REVISION;
    registry = {
      at: Date.now(),
      ready: Boolean(
        pluginVerified &&
        health.ok &&
        health.data?.ok &&
        health.data?.spiderJar,
      ),
      pluginVerified,
      pluginError: !artifacts.ok
        ? artifacts.reason
        : !runtimeDigestMatches
          ? 'runtime-plugin-digest-mismatch'
          : undefined,
      version: clip(health.data?.version, 32) || 'unknown',
      revision,
      approved,
      managed,
      plugin: artifacts.ok
        ? { sha256: artifacts.pluginSha256, md5: artifacts.pluginMd5 }
        : undefined,
      identity: pluginVerified
        ? computeIdentity({
            meowVersion: health.data?.version,
            sites,
            approved,
            pluginSha256: artifacts.pluginSha256,
            configSha256: managed ? managed.digest : artifacts.configSha256,
            revision,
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

// Launcher acknowledges only after stopping the previous child and installing
// the selected bytes. A TCP failure or a changed uptime is not proof of either.
async function waitForRuntime(manifest, digest, required) {
  const deadline = Date.now() + APPLY_TIMEOUT_MS;
  let code = 'not-ready';
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, APPLY_POLL_MS));
    const ack = installed();
    if (ack === 'failed:' + digest)
      return { ok: false, code: 'install-failed' };
    if (ack !== digest) continue;
    try {
      const { health, rows } = await fetchRuntime(AbortSignal.timeout(6000));
      if (!health.ok || !health.data?.ok || !health.data?.spiderJar) continue;
      if (
        health.data.spiderJarSha256 &&
        health.data.spiderJarSha256.toLowerCase() !== PLUGIN_SHA256
      )
        return { ok: false, code: 'plugin-digest-mismatch' };
      const sites = manifest
        ? reconcileManaged(rows, manifest)
        : reconcileSites(rows, startupArtifacts.reviewedSite);
      // 20bd82b omits unloadable classes from /api/sites. Its pending
      // endpoint uses the original key, never a runtime binding.
      if (
        manifest &&
        sites.some((s) => s[PROBLEM]?.code === 'runtime-missing')
      ) {
        const pending = await meowFetch('/api/sites/pending', {
          signal: AbortSignal.timeout(3000),
          timeoutMs: 3000,
        });
        if (pending.ok && Array.isArray(pending.data)) {
          for (const site of sites) {
            if (site[PROBLEM]?.code !== 'runtime-missing') continue;
            const matches = pending.data.filter(
              (row) => row?.key === site.upstreamKey && row.api === site.api,
            );
            if (
              matches.length === 1 &&
              /^缺少对应的 spider 类/.test(matches[0].reason)
            )
              site[PROBLEM] = {
                code: 'class-missing',
                reason: '本地插件缺少该站点类',
              };
          }
        }
      }
      const allowed = manifest
        ? new Set(manifest.map((s) => s.sourceId))
        : APPROVED;
      const usable = sites.filter(
        (site) => !classifySite(site, allowed) && searchable(site),
      );
      if (!usable.length) {
        code = 'no-site-registered';
        continue;
      }
      if (
        sites.some(
          (site) =>
            site[PROBLEM] &&
            (required.has(site.key) ||
              ['pending', 'runtime-missing'].includes(site[PROBLEM].code)),
        )
      ) {
        code = 'incomplete-registration';
        continue;
      }
      return { ok: true, sites, usable: usable.map((s) => s.key) };
    } catch (error) {
      if (error.code === 'site-contract-mismatch')
        return { ok: false, code: error.code };
    }
  }
  return { ok: false, code };
}

function manifestSummary(sites) {
  return sites.map((site) => ({
    sourceId: site.key,
    upstreamKey: site.upstreamKey,
    ...(site[PROBLEM] && {
      reasonCode: site[PROBLEM].code,
      unavailableReason: site[PROBLEM].reason,
    }),
  }));
}

/**
 * Applies a confirmed site list. Serialised; refuses a stale base revision.
 * On failure the previous selection (or the legacy configuration) is put
 * back and the caller is told whether it came back healthy.
 */
export async function applyManagedConfig(body) {
  if (!STATE_DIR) throw new UpstreamError('managed-disabled', 404, false);
  if (applying) throw new UpstreamError('apply-busy', 409, true);
  if (!startupArtifacts.ok || !verifyApprovedArtifacts().ok)
    throw new UpstreamError('plugin-digest-mismatch', 409, false);
  const fingerprint = String(body.fingerprint || '');
  if (!HEX64.test(fingerprint))
    throw new UpstreamError('bad-request', 400, false);
  const plans = planSites(body.sites);
  if (new Set(plans.map((site) => site.upstreamKey)).size !== plans.length)
    throw new UpstreamError('sites-not-compatible', 422, false);
  if (
    !plans.length ||
    !Array.isArray(body.sites) ||
    body.sites.length > MANAGED_LIMITS.sites ||
    plans.some((plan) => plan.status !== 'ok')
  )
    throw new UpstreamError('sites-not-compatible', 422, false);
  const current = readManaged();
  const currentRevision = current ? current.revision : REVISION;
  if (body.baseRevision !== currentRevision)
    throw new UpstreamError('revision-mismatch', 409, false);
  const manifest = plans.map((plan) => ({
    sourceId: plan.sourceId,
    upstreamKey: plan.upstreamKey,
    name: plan.name,
    api: plan.api,
    ext: plan.ext,
    searchable: plan.searchable,
  }));
  const text = managedConfigText(manifest);
  const digest = sha256(Buffer.from(text));
  applying = { startedAt: Date.now() };
  registry = undefined;
  try {
    if (current && current.digest === digest && installed() === digest) {
      const checked = await waitForRuntime(
        manifest,
        digest,
        new Set(current.usable ?? current.sites.map((s) => s.sourceId)),
      );
      if (!checked.ok) throw new UpstreamError('registry-mismatch', 409, false);
      if (current.fingerprint !== fingerprint)
        writeAtomic(
          join(STATE_DIR, 'active.json'),
          JSON.stringify({ ...current, fingerprint }),
        );
      lastApply = { at: new Date().toISOString(), ok: true, code: 'unchanged' };
      return { revision: current.revision, unchanged: true };
    }
    const required = new Set(
      current?.usable ?? current?.sites.map((s) => s.sourceId) ?? APPROVED,
    );
    mkdirSync(join(STATE_DIR, 'versions'), { recursive: true });
    writeAtomic(versionPath(digest), text);
    writeLaunch(digest);
    const result = await waitForRuntime(manifest, digest, required);
    if (result.ok) {
      const revision = Math.max(currentRevision, REVISION) + 1;
      writeAtomic(
        join(STATE_DIR, 'active.json'),
        JSON.stringify({
          revision,
          digest,
          fingerprint,
          sites: manifest,
          usable: result.usable,
          missing: result.sites
            .filter((s) => s[PROBLEM]?.code === 'class-missing')
            .map((s) => s.key),
          appliedAt: new Date().toISOString(),
          previous: current
            ? { revision: current.revision, digest: current.digest }
            : null,
        }),
      );
      lastApply = { at: new Date().toISOString(), ok: true, code: 'applied' };
      return { revision, sites: manifestSummary(result.sites) };
    }
    // Put the previous selection back and wait for it to come up again.
    writeLaunch(current?.digest || '');
    const restored =
      current || startupArtifacts.reviewedSite
        ? await waitForRuntime(
            current?.sites,
            current?.digest || 'legacy',
            required,
          )
        : { ok: false };
    lastApply = {
      at: new Date().toISOString(),
      ok: false,
      code: result.code,
      fingerprint,
      rolledBack: restored.ok,
    };
    const error = new UpstreamError('apply-failed', 502, false);
    error.detail = { reason: result.code, rolledBack: restored.ok };
    throw error;
  } finally {
    applying = null;
    registry = undefined;
  }
}

/** Re-select the recorded version after a crash between "launch" and active.json. */
function syncLaunchSelection() {
  if (!STATE_DIR) return;
  try {
    mkdirSync(join(STATE_DIR, 'versions'), { recursive: true });
    writeLaunch(readManaged()?.digest || '');
  } catch (error) {
    console.error(
      `tvbox-bridge-meow: state directory is not writable (${error?.code || 'error'})`,
    );
  }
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
        ...(!title && { generatedTitle: true }),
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
  if (HLS_EXT.test(url)) return { type: 'hls' };
  if (FILE_EXT.test(url)) return { type: 'file' };
  const sniffSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(SNIFF_TIMEOUT_MS),
  ]);
  try {
    let current = await validatePublicMediaUrl(url, { resolveDns: true });
    if (!current) return { reason: 'probe-failed' };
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
        if (hop >= MAX_SNIFF_REDIRECTS) return { reason: 'redirect-limit' };
        const nextUrl = new URL(
          response.headers.get('location'),
          current,
        ).toString();
        current = await validatePublicMediaUrl(nextUrl, { resolveDns: true });
        if (!current) return { reason: 'redirect-rejected' };
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if ([401, 403].includes(response.status)) return { reason: 'probe-denied' };
        if ([404, 410].includes(response.status)) return { reason: 'probe-missing' };
        if (response.status === 429) return { reason: 'probe-rate-limited' };
        return { reason: 'probe-failed' };
      }
      const type = String(response.headers.get('content-type') || '');
      const head = (await readAtMostBytes(response, LIMITS.sniffBytes)).toString('utf8');
      sniffSignal.throwIfAborted();
      if (/mpegurl/i.test(type) || head.trimStart().startsWith('#EXTM3U'))
        return { type: 'hls' };
      if (/^video\//i.test(type)) return { type: 'file' };
      return { reason: 'unknown-format' };
    }
  } catch (error) {
    if (signal.aborted) throw error;
    if (sniffSignal.aborted) return { reason: 'probe-timeout' };
  }
  return { reason: 'probe-failed' };
}

// ----------------------------------------------------------------- server

async function readBody(req, limit = LIMITS.requestBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) {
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
    if (applying)
      return send(res, 200, {
        ready: false,
        pluginVerified: true,
        version: `meow-${registry?.version || 'unknown'}`,
        capabilities: ['search', 'detail', 'play'],
        error: 'applying',
      });
    const current = await loadRegistry(signal).catch((error) => ({
      pluginError:
        error instanceof UpstreamError ? error.code : 'upstream-error',
    }));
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
      const verdict = classifySite(site, current.approved);
      sources.push({
        sourceId: key,
        ...(site.upstreamKey && { upstreamKey: site.upstreamKey }),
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
      revision: current.revision,
      identity: current.identity,
      pluginVerified: true,
      plugin: current.plugin,
      managed: {
        enabled: Boolean(STATE_DIR),
        active: Boolean(current.managed),
        ...(current.managed && {
          fingerprint: current.managed.fingerprint,
          appliedAt: current.managed.appliedAt,
        }),
        ...(lastApply && { lastApply }),
      },
      sources,
    });
  }

  if (
    req.method === 'POST' &&
    (url.pathname === '/v1/config' || url.pathname === '/v1/config/plan')
  ) {
    let body;
    try {
      body = JSON.parse(await readBody(req, MANAGED_LIMITS.requestBytes));
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      return fail(res, 400, 'bad-request', 'config');
    }
    if (!body || typeof body !== 'object' || body.configId !== CONFIG_ID)
      return fail(res, 403, 'config-not-approved', 'config');
    if (url.pathname === '/v1/config/plan') {
      if (!STATE_DIR) return fail(res, 404, 'managed-disabled', 'config');
      return send(res, 200, {
        plugin: startupArtifacts.ok
          ? { sha256: startupArtifacts.pluginSha256 }
          : undefined,
        revision: readManaged()?.revision ?? REVISION,
        sites: planSites(body.sites).map(
          ({ upstreamKey, status, code, reason, sourceId }) => ({
            upstreamKey,
            status,
            ...(sourceId && { sourceId }),
            ...(code && { code, reason }),
          }),
        ),
      });
    }
    try {
      const result = await applyManagedConfig(body);
      const current = await loadRegistry(signal).catch(() => null);
      return send(res, 200, {
        ...result,
        identity: current?.identity || '',
      });
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      return send(res, error.status, {
        code: error.code,
        stage: 'config',
        retryable: error.retryable,
        ...(error.detail || {}),
      });
    }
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
  if (body.configId !== CONFIG_ID || body.revision !== current.revision)
    return fail(res, 409, 'revision-mismatch', stage);
  if (body.identity !== current.identity)
    return fail(res, 409, 'identity-mismatch', stage);
  const sourceId = clip(body.sourceId, 256);
  const site = current.sites.get(sourceId);
  if (
    body.sourceId !== sourceId ||
    !site ||
    classifySite(site, current.approved)
  )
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
      const meta = recentMeta.get(
        `${current.identity}\0${sourceId}\0${videoId}`,
      );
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
      return unsupportedMedia(res, 'parser-required');
    if (!mediaUrl) return unsupportedMedia(res, 'empty-url');
    if (mediaUrl.length > LIMITS.url) return unsupportedMedia(res, 'url-too-long');
    if (!(await validatePublicMediaUrl(mediaUrl)))
      return unsupportedMedia(res, 'address-rejected');
    const headers = normalizeHeaders(data.header);
    const { type, reason } = await mediaType(mediaUrl, headers, deadline);
    if (!type) return unsupportedMedia(res, reason);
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
  syncLaunchSelection();
  createServer().listen(PORT, '0.0.0.0', () => {
    const managed = readManaged();
    console.log(
      `tvbox-bridge-meow (experimental) listening on :${PORT}; ${
        managed
          ? `managed revision ${managed.revision}, sites: ${managed.sites.length}`
          : `approved sites: ${APPROVED.size}`
      }`,
    );
  });
}
