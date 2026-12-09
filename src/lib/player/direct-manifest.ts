import {
  type AdFilterConfig,
  DEFAULT_AD_FILTER_CONFIG,
  filterM3U8WithBypass,
} from '../ad-filter';
import { getBaseUrl, resolveUrl } from '../m3u8-url';

/**
 * 清单直连：服务器把 m3u8 改写成 /api/proxy/m3u8-filter?url=原始地址&sig=...，
 * 浏览器先直接请求原始地址（省掉 Cloudflare/Tunnel/服务器绕路），
 * 去广告在浏览器里用同一份 filterM3U8 规则完成；直连失败再回退到服务器代理地址。
 *
 * 安全：客户端只会加载「服务器自己写进带签名代理地址里的原始地址」，
 * 不接受任何别的来源，也不新增任何服务器端抓取接口。
 */

const FILTER_PROXY_PATH = '/api/proxy/m3u8-filter';
const PROXY_HOSTS_KEY = 'deco_m3u8_proxy_hosts';
export const PROXY_HOST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PROXY_HOSTS = 200;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 环境变量 M3U8_CLIENT_DIRECT，默认 true；false/0/off 关闭 */
export function parseClientDirectFlag(value: string | undefined): boolean {
  if (value === undefined) return true;
  return !['false', '0', 'off'].includes(value.trim().toLowerCase());
}

/**
 * 服务器端：是否启用浏览器清单直连。除了 M3U8_CLIENT_DIRECT（默认 true），
 * 还要求 M3U8_DIRECT_MEDIA 开启：分片本来就由服务器代理时，直连清单会让分片绕过代理。
 */
export function isClientDirectConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const directMedia = ['true', '1'].includes(
    (env.M3U8_DIRECT_MEDIA || '').trim().toLowerCase(),
  );
  return directMedia && parseClientDirectFlag(env.M3U8_CLIENT_DIRECT);
}

/** 浏览器端读取 layout.tsx 注入的 window.RUNTIME_CONFIG.M3U8_CLIENT_DIRECT */
export function isClientDirectEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  const config = (
    window as unknown as { RUNTIME_CONFIG?: { M3U8_CLIENT_DIRECT?: unknown } }
  ).RUNTIME_CONFIG;
  return config?.M3U8_CLIENT_DIRECT === true;
}

/**
 * 从服务器改写的 /api/proxy/m3u8-filter?url=...&sig=... 里取出原始 m3u8 地址。
 * 不是（带签名的）改写地址时返回 null，调用方原样使用传入地址。
 */
export function extractDirectManifestUrl(
  src: string,
  pageProtocol?: string,
): string | null {
  if (!src) return null;
  try {
    const parsed = new URL(src, 'http://localhost');
    if (parsed.pathname !== FILTER_PROXY_PATH) return null;
    if (!parsed.searchParams.get('sig')) return null;

    const upstream = parsed.searchParams.get('url');
    if (!upstream || !/^https?:\/\//i.test(upstream)) return null;
    // https 页面不能加载 http 清单（混合内容会被浏览器拦截），直接走代理
    if (pageProtocol === 'https:' && /^http:/i.test(upstream)) return null;
    // 原始地址本身又是代理地址时不处理
    if (new URL(upstream).pathname.startsWith('/api/proxy/')) return null;
    return upstream;
  } catch {
    return null;
  }
}

function readProxyHosts(
  storage: KeyValueStorage | null,
): Record<string, number> {
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(PROXY_HOSTS_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

/** 这个主机是否被记为「必须走代理」（24 小时内） */
export function isProxyRequiredHost(
  host: string,
  now = Date.now(),
  storage: KeyValueStorage | null = getStorage(),
): boolean {
  const markedAt = readProxyHosts(storage)[host.toLowerCase()];
  return (
    typeof markedAt === 'number' &&
    markedAt <= now &&
    now - markedAt < PROXY_HOST_TTL_MS
  );
}

/** 记下「这个主机直连失败，必须走代理」，顺便清掉过期和超出上限的记录 */
export function markProxyRequiredHost(
  host: string,
  now = Date.now(),
  storage: KeyValueStorage | null = getStorage(),
): void {
  if (!storage || !host) return;
  const entries = Object.entries(readProxyHosts(storage))
    .filter(
      ([, markedAt]) =>
        typeof markedAt === 'number' && now - markedAt < PROXY_HOST_TTL_MS,
    )
    .filter(([key]) => key !== host.toLowerCase());
  entries.push([host.toLowerCase(), now]);
  entries.sort((a, b) => b[1] - a[1]);
  try {
    storage.setItem(
      PROXY_HOSTS_KEY,
      JSON.stringify(Object.fromEntries(entries.slice(0, MAX_PROXY_HOSTS))),
    );
  } catch {
    // 存储不可用时忽略，下次仍会先尝试直连
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * 播放地址的直连清单地址：开关开启、是带签名的代理地址、且主机没被标记为必须走代理时返回，
 * 否则返回 null（继续用传入地址）。
 */
export function resolveDirectManifestUrl(src: string): string | null {
  if (!isClientDirectEnabled()) return null;
  const direct = extractDirectManifestUrl(
    src,
    typeof window === 'undefined' ? undefined : window.location.protocol,
  );
  if (!direct || isProxyRequiredHost(hostOf(direct))) return null;
  return direct;
}

/**
 * 两个播放地址最终是否让播放器加载同一个媒体。
 * 多个源常共用同一 CDN 的 m3u8，换源后地址相同（或直连后相同），播放器不会重新加载。
 */
export function isSamePlayerMedia(a: string, b: string): boolean {
  if (!a || !b) return false;
  return (
    (resolveDirectManifestUrl(a) || a) === (resolveDirectManifestUrl(b) || b)
  );
}

/** 记录直连失败的主机（传入失败时使用的直连地址） */
export function markDirectManifestFailed(directUrl: string): void {
  markProxyRequiredHost(hostOf(directUrl));
}

/** 取 m3u8 地址（代理地址会先还原成原始地址）的主机名，取不到返回空字符串 */
export function getManifestHost(url: string): string {
  return hostOf(extractDirectManifestUrl(url) || url);
}

/** 浏览器端读取 RUNTIME_CONFIG 里服务器注入的广告判定阈值，缺省用默认值 */
export function getBrowserAdFilterConfig(): AdFilterConfig {
  const injected =
    typeof window === 'undefined'
      ? undefined
      : (
          window as unknown as {
            RUNTIME_CONFIG?: { AD_FILTER_CONFIG?: Partial<AdFilterConfig> };
          }
        ).RUNTIME_CONFIG?.AD_FILTER_CONFIG;
  return { ...DEFAULT_AD_FILTER_CONFIG, ...injected };
}

/**
 * 浏览器内去广告，效果和服务器代理一致：先把分片地址变成绝对地址（和服务器改写一致，
 * 域名类广告规则才能命中），再走 filterM3U8，误判保护也相同。主播放列表原样返回。
 */
export function filterPlaylistInBrowser(
  content: string,
  playlistUrl: string,
  config: AdFilterConfig = getBrowserAdFilterConfig(),
): string {
  if (content.includes('#EXT-X-STREAM-INF')) return content;
  const baseUrl = getBaseUrl(playlistUrl);
  const absolute = content
    .split('\n')
    .map((rawLine) => {
      const line = rawLine.trimEnd();
      return line && !line.startsWith('#') ? resolveUrl(baseUrl, line) : line;
    })
    .join('\n');
  return filterM3U8WithBypass(absolute, config).body;
}
