import JSON5 from 'json5';
import { createDecipheriv, createHash } from 'node:crypto';

import type { TvboxIssue, TvboxSite } from './types';
import { fetchPublicHttp, PublicHttpError } from '../public-http';
import { isAdultSite } from '../source-pool';
import { endpointId } from '../source-pool-model';
import { isPublicHttpUrl } from '../url-guard';

export const TVBOX_LIMITS = {
  depth: 3,
  repositories: 16,
  sites: 1200,
  bytes: 1024 * 1024,
  wireBytes: 512 * 1024,
  repositoryMs: 5000,
  totalMs: 22000,
  concurrency: 3,
};

export interface ParsedSite extends TvboxSite {
  api?: string;
  ext?: string | Record<string, unknown>;
  spider?: string;
  jar?: string;
  /** Server-only: the plugin class (`csp_Name`) of a type 3 site. */
  cspApi?: string;
  /** Server-only: MD5 the subscription declares for its spider (`;md5;`). */
  pluginMd5?: string;
  /** Plugin runtime the site needs. */
  runtime?: 'csp' | 'js' | 'py' | 'other';
}

/** MD5 declared in a TVBox spider address (`url;md5;<hex>`), if any. */
export function declaredMd5(spec: unknown) {
  if (typeof spec !== 'string') return undefined;
  const at = spec.toLowerCase().indexOf(';md5;');
  return at < 0
    ? undefined
    : spec
        .slice(at + 5)
        .match(/[\da-f]{32}/i)?.[0]
        .toLowerCase();
}

/**
 * TVBox subscriptions are often wrapped: an image with `xxxxxxxx**<base64>`
 * appended, and/or the FongMi `$#key#$` AES-CBC hex form (`2423...`). This
 * mirrors the common client decoder. It only decodes data; nothing runs.
 */
export function unwrapSubscription(bytes: Uint8Array): Uint8Array {
  let text = Buffer.from(bytes).toString('latin1');
  if (/^\s*[{[/]/.test(text)) return bytes;
  const marker = /[A-Za-z0-9]{8}\*\*/.exec(text);
  if (marker) {
    const payload = text.slice(marker.index + 10).replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(payload)) return bytes;
    bytes = Buffer.from(payload, 'base64');
    text = Buffer.from(bytes).toString('latin1');
  }
  const hex = text.trim();
  if (hex.startsWith('2423') && /^[\da-f]+$/i.test(hex)) {
    const keyEnd = hex.indexOf('2324');
    if (keyEnd < 0 || hex.length - 26 <= keyEnd + 4) return bytes;
    const key = Buffer.from(hex.slice(0, keyEnd + 4), 'hex')
      .toString('latin1')
      .replace('$#', '')
      .replace('#$', '');
    const iv = Buffer.from(hex.slice(-26), 'hex').toString('latin1');
    if (key.length > 16 || iv.length > 16) return bytes;
    const pad = (value: string) =>
      Buffer.from(value + '0000000000000000'.slice(value.length), 'latin1');
    try {
      const decipher = createDecipheriv('aes-128-cbc', pad(key), pad(iv));
      return Buffer.concat([
        decipher.update(Buffer.from(hex.slice(keyEnd + 4, -26), 'hex')),
        decipher.final(),
      ]);
    } catch {
      return bytes;
    }
  }
  return bytes;
}

export const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');
export const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function publicAddress(value: unknown, base?: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048)
    return undefined;
  try {
    const url = new URL(value.trim(), base);
    if (!isPublicHttpUrl(url.href) || url.username || url.password)
      return undefined;
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

function declared(value: unknown) {
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  return undefined;
}

function opaquePath(value: unknown, base: string) {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  if (!/^\.{0,2}\/|^https?:/i.test(value)) return value;
  try {
    return new URL(value, base).href;
  } catch {
    return value;
  }
}

function safeLabel(value: unknown, fallback: string) {
  if (typeof value !== 'string') return fallback;
  const text = value
    .replace(/https?:\/\/\S+/gi, '[链接]')
    .replace(/\p{Cc}/gu, '')
    .trim();
  return text.slice(0, 120) || fallback;
}

function classify(
  value: unknown,
  base: string,
  repository: string,
  index: number,
  global: Record<string, unknown>,
): ParsedSite {
  const entry = record(value);
  const key =
    typeof entry?.key === 'string' && entry.key.trim()
      ? entry.key.trim().slice(0, 160)
      : '';
  const type =
    typeof entry?.type === 'number' && Number.isSafeInteger(entry.type)
      ? entry.type
      : null;
  const name = safeLabel(
    entry?.name,
    key ? safeLabel(key, '未命名站点') : '未命名站点',
  );
  const rawApi = typeof entry?.api === 'string' ? entry.api.trim() : '';
  const scripted =
    /^(?:csp_|assets:|clan:)|\.(?:js|mjs|py|jar)(?:[?#]|$)/i.test(rawApi);
  const api = scripted ? undefined : publicAddress(rawApi, base);
  const ext =
    typeof entry?.ext === 'string'
      ? opaquePath(entry.ext, base)
      : record(entry?.ext);
  const jar = opaquePath(entry?.jar, base);
  const spider = opaquePath(entry?.spider ?? global.spider, base);
  const searchable = declared(entry?.searchable);
  const ownHeaders = entry?.headers ?? entry?.header;
  const cspApi = /^csp_\w{1,64}$/.test(rawApi) ? rawApi : undefined;
  const dependencies = [
    ...(jar ? ['站点 JAR'] : []),
    ...(spider ? [entry?.spider ? '站点 Spider' : '全局 Spider'] : []),
    ...(ext ? ['ext'] : []),
    ...(ownHeaders || global.headers || global.header ? ['请求头声明'] : []),
    ...(scripted ? [/^csp_/i.test(rawApi) ? 'CSP' : '插件'] : []),
  ];
  const site: ParsedSite = {
    id: `tvb_${sha256(JSON.stringify([repository, key || index]))}`,
    key,
    name,
    type,
    api,
    ext,
    jar,
    spider,
    cspApi,
    runtime: cspApi
      ? 'csp'
      : /\.m?js(?:[?#]|$)/i.test(rawApi)
        ? 'js'
        : /\.py(?:[?#]|$)/i.test(rawApi)
          ? 'py'
          : 'other',
    pluginMd5: declaredMd5(entry?.spider ?? global.spider),
    searchable,
    quickSearch: declared(entry?.quickSearch),
    dependencies,
    host: api ? new URL(api).host : undefined,
    category: 'unknown',
    reason: '未知站点类型',
    stage: 'unverified',
  };
  const set = (category: TvboxSite['category'], reason: string) =>
    Object.assign(site, { category, reason });
  if (!entry || !key) return set('filtered', '缺少有效站点 key');
  if (
    isAdultSite({
      key,
      name,
      api: rawApi,
      is_adult: entry.is_adult ?? entry.adult,
    })
  )
    return set('filtered', '成人内容策略');
  if (
    cspApi &&
    (declared(entry.disabled) === true || declared(entry.enabled) === false)
  )
    return set('filtered', '站点已禁用');
  if (searchable === false) return set('filtered', '站点声明禁搜');
  if (
    /直播|推送|设置token|壁纸|应用商店|\bcsp_(?:pushagent|alllive|market)\b/i.test(
      `${key} ${name} ${rawApi}`,
    ) ||
    declared(entry.live) === true ||
    declared(entry.push) === true
  )
    return set('filtered', '直播、推送或辅助功能');
  if (type === 3 || scripted || jar || entry.spider)
    return set('bridge', '插件站点，需要 Bridge 运行');
  if (type === 0) return set('adapter', 'XML 采集协议待适配');
  if (type === 4) return set('adapter', '扩展 HTTP 协议待适配');
  if (type === 2) return set('unknown', '客户端私有协议待确认');
  if (type !== 1) return site;
  if (!api) return set('filtered', '缺少安全的 HTTP(S) CMS 地址');
  if (ownHeaders || global.headers || global.header || ext)
    return set('adapter', '声明额外参数或请求头，需确认协议和认证范围');
  const reserved = ['ac', 'wd', 'pg', 'ids'];
  if (reserved.some((parameter) => new URL(api).searchParams.has(parameter)))
    return set('adapter', '端点已有保留的 CMS 查询参数');
  return set('cms', 'JSON CMS 候选，等待协议验证');
}

function decode(text: string): Record<string, unknown> | string {
  const clean = text.replace(/^\uFEFF/, '').trim();
  if (!clean) return 'empty';
  if (/^\s*</.test(clean)) return 'html';
  if (
    !clean.startsWith('{') &&
    !clean.startsWith('/') &&
    !clean.startsWith('[')
  )
    return 'format';
  let value: unknown;
  try {
    value = JSON.parse(clean);
  } catch {
    try {
      value = JSON5.parse(clean);
    } catch {
      return 'syntax';
    }
  }
  const root = record(value);
  if (!root) return 'format';
  const single = Object.hasOwn(root, 'sites');
  const multi = Object.hasOwn(root, 'urls');
  if (
    single === multi ||
    (single ? !Array.isArray(root.sites) : !Array.isArray(root.urls))
  )
    return 'format';
  if (!(single ? (root.sites as unknown[]) : (root.urls as unknown[])).length)
    return 'empty';
  return root;
}

export async function inspectSubscription(
  raw: string,
  {
    signal,
    fetcher = fetchPublicHttp,
  }: { signal?: AbortSignal; fetcher?: typeof fetchPublicHttp } = {},
) {
  const deadline = AbortSignal.timeout(TVBOX_LIMITS.totalMs);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const issues: TvboxIssue[] = [];
  const sites: ParsedSite[] = [];
  const digestParts: string[] = [];
  const initial = publicAddress(raw);
  if (!initial) return { sites, issues: [{ code: 'unsafe' }], digest: '' };
  type Task = { url: string; identity: string; ancestors: string[] };
  let tasks: Task[] = [{ url: initial, identity: 'root', ancestors: [] }];
  const scheduled = new Set([initial]);
  const visitedFinal = new Set<string>();
  const redirects = new Map<string, string>();
  const graph = new Map<string, string[]>();
  for (let depth = 0; tasks.length; depth++) {
    const children: Task[] = [];
    for (
      let i = 0;
      i < tasks.length && !abort.aborted;
      i += TVBOX_LIMITS.concurrency
    ) {
      const batch = tasks.slice(i, i + TVBOX_LIMITS.concurrency);
      const documents = await Promise.all(
        batch.map(async ({ url }) => {
          try {
            const response = await fetcher(url, {
              signal: abort,
              lane: 'subscription',
              timeoutMs: TVBOX_LIMITS.repositoryMs,
              maxBytes: TVBOX_LIMITS.bytes,
              maxWireBytes: TVBOX_LIMITS.wireBytes,
            });
            if (!response.ok)
              return { issue: { code: 'http', status: response.status } };
            const wire = new Uint8Array(await response.arrayBuffer());
            if (wire.length > TVBOX_LIMITS.bytes)
              return { issue: { code: 'limit' } };
            const bytes = unwrapSubscription(wire);
            if (bytes.length > TVBOX_LIMITS.bytes)
              return { issue: { code: 'limit' } };
            const text = new TextDecoder('utf-8', { fatal: true }).decode(
              bytes,
            );
            const root = decode(text);
            return typeof root === 'string'
              ? { issue: { code: root } }
              : { root, hash: sha256(bytes), final: response.url || url };
          } catch (error) {
            return {
              issue: {
                code:
                  error instanceof PublicHttpError ? error.code : 'encoding',
              },
            };
          }
        }),
      );
      for (const [index, item] of documents.entries()) {
        const task = batch[index];
        const host = new URL(task.url).host;
        if (item.issue) {
          issues.push({
            ...item.issue,
            host,
            ...(task.identity !== 'root' &&
              [
                'http',
                'timeout',
                'format',
                'html',
                'syntax',
                'empty',
                'encoding',
                'network',
              ].includes(item.issue.code) && { recoverableChild: true }),
          });
          continue;
        }
        const { root, final, hash } = item;
        if (task.ancestors.includes(final)) {
          issues.push({ code: 'cycle', host });
          continue;
        }
        redirects.set(task.url, final);
        if (visitedFinal.has(final)) continue;
        visitedFinal.add(final);
        digestParts.push(JSON.stringify([task.identity, final, hash]));
        if (Array.isArray(root.sites)) {
          const space = TVBOX_LIMITS.sites - sites.length;
          if (root.sites.length > space)
            issues.push({ code: 'site-limit', host });
          sites.push(
            ...root.sites
              .slice(0, space)
              .map((entry, ix) =>
                classify(entry, final, task.identity, ix, root),
              ),
          );
          continue;
        }
        const ancestors = [...task.ancestors, task.url, final];
        const edges: string[] = [];
        graph.set(final, edges);
        for (const entry of (root.urls as unknown[]).slice(
          0,
          TVBOX_LIMITS.repositories + 1,
        )) {
          const url = publicAddress(record(entry)?.url ?? entry, final);
          if (!url || ancestors.includes(url)) {
            issues.push({ code: url ? 'cycle' : 'unsafe-child', host });
            continue;
          }
          edges.push(url);
          if (scheduled.has(url)) continue;
          if (
            depth >= TVBOX_LIMITS.depth ||
            scheduled.size >= TVBOX_LIMITS.repositories
          ) {
            issues.push({ code: 'repository-limit', host });
            continue;
          }
          scheduled.add(url);
          children.push({ url, identity: url, ancestors });
        }
        if ((root.urls as unknown[]).length > TVBOX_LIMITS.repositories + 1)
          issues.push({ code: 'repository-limit', host });
      }
    }
    if (abort.aborted) {
      issues.push({ code: signal?.aborted ? 'cancelled' : 'timeout' });
      break;
    }
    tasks = children;
  }
  const finished = new Set<string>();
  const path = new Set<string>();
  const hasCycle = (requested: string): boolean => {
    const url = redirects.get(requested) || requested;
    if (path.has(url)) return true;
    if (finished.has(url)) return false;
    path.add(url);
    const cyclic = (graph.get(url) || []).some(hasCycle);
    path.delete(url);
    finished.add(url);
    return cyclic;
  };
  if (
    ![...issues].some(({ code }) => code === 'cycle') &&
    [...graph.keys()].some(hasCycle)
  )
    issues.push({ code: 'cycle' });

  const ids = new Map<string, ParsedSite[]>();
  for (const site of sites) {
    const group = ids.get(site.id) || [];
    group.push(site);
    ids.set(site.id, group);
  }
  for (const group of ids.values()) {
    if (group.length < 2) continue;
    const seen = new Set<string>();
    for (const [index, site] of group.entries()) {
      const endpoint = site.api ? endpointId(site.api, true) : String(index);
      site.id = `${site.id}_${sha256(endpoint)}`;
      if (seen.has(site.id)) {
        site.id += `_${index}`;
        site.duplicate = 'subscription';
      }
      seen.add(site.id);
    }
  }
  return { sites, issues, digest: sha256(digestParts.join('\n')) };
}
