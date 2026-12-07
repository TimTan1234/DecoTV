/**
 * SSRF 防护（仅服务端）：候选源和订阅都是不可信的，它们的响应还会决定服务器去请求哪些 m3u8 / 分片地址，
 * 所以所有对外请求都要走 guardedFetch。
 * 不要在客户端组件里引入这个文件（用了 node:dns）。
 */

export const BLOCKED_URL_MESSAGE = '目标地址指向内网，已拦截';
const MAX_REDIRECTS = 5;

export class BlockedUrlError extends Error {
  constructor(message = BLOCKED_URL_MESSAGE) {
    super(message);
    this.name = 'BlockedUrlError';
  }
}

/** 私有、环回、链路本地、保留地址（IPv4 或 IPv6 字面量）。 */
export function isPrivateAddress(address: string): boolean {
  const host = address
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

  // IPv4 映射地址：::ffff:a.b.c.d 或 ::ffff:xxxx:xxxx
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

  // ::、::1 及其余以 :: 开头的（IPv4 兼容等）一律拒绝
  if (host.startsWith('::')) return true;
  const first = parseInt(host.split(':')[0], 16);
  if (!Number.isFinite(first)) return true;
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 唯一本地
    (first & 0xffc0) === 0xfe80 || // fe80::/10 链路本地
    (first & 0xffc0) === 0xfec0 || // fec0::/10 站点本地
    (first & 0xff00) === 0xff00 // 多播
  );
}

/** 只接受指向公网主机的 http(s) 地址；字面量内网 IP 和 localhost 一类主机名一律拒绝。 */
export function isPublicHttpUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;

  const host = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }
  return !isPrivateAddress(host);
}

/** 域名解析到内网地址时返回 true；解析失败不算，交给 fetch 自己报错。 */
async function resolvesToPrivateAddress(hostname: string): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (/^[\d.]+$/.test(host) || host.includes(':')) return false; // 字面量已由 isPublicHttpUrl 判过
  try {
    // webpackIgnore / turbopackIgnore：让打包器不去解析 node 内置模块，运行时按原生 import 加载
    const { lookup } = await import(
      /* webpackIgnore: true */ /* turbopackIgnore: true */ 'node:dns/promises'
    );
    const addresses = await lookup(host, { all: true });
    return addresses.some((a) => isPrivateAddress(a.address));
  } catch {
    return false;
  }
}

/** 地址不是公网 http(s)（含 DNS 指向内网）就抛 BlockedUrlError。 */
export async function assertPublicUrl(rawUrl: string): Promise<void> {
  if (!isPublicHttpUrl(rawUrl)) throw new BlockedUrlError();
  if (await resolvesToPrivateAddress(new URL(rawUrl.trim()).hostname)) {
    throw new BlockedUrlError();
  }
}

/**
 * 带 SSRF 防护的 fetch：手动跟随重定向（最多 5 跳），每一跳之前都检查目标地址。
 * 注意：检查时的 DNS 解析和 fetch 自己的解析是两次，无法完全杜绝 DNS rebinding。
 */
export async function guardedFetch(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    await assertPublicUrl(current);
    const response = await fetch(current, { ...init, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      return response;
    }
    response.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new Error('重定向次数过多');
    current = new URL(location, current).toString();
  }
}
