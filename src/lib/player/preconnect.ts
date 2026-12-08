import {
  extractDirectManifestUrl,
  isProxyRequiredHost,
} from './direct-manifest';

// 同一个来源只插入一次 <link rel="preconnect">
const preconnected = new Set<string>();

/**
 * 给 url 的来源插入 <link rel="preconnect" crossorigin>，提前完成 DNS、TCP 和 TLS。
 * 跳过：非 http(s)、和当前页面同源、已记为「必须走代理」的主机、已插入过的来源。
 * 返回是否真的插入了。
 */
export function preconnectUrl(
  url: string | undefined | null,
  doc: typeof document | undefined = typeof document === 'undefined'
    ? undefined
    : document,
): boolean {
  if (!url || !doc) return false;
  try {
    const parsed = new URL(url, doc.baseURI);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.origin === doc.location?.origin) return false;
    if (isProxyRequiredHost(parsed.hostname)) return false;
    if (preconnected.has(parsed.origin)) return false;

    const link = doc.createElement('link');
    link.rel = 'preconnect';
    link.href = parsed.origin;
    link.setAttribute('crossorigin', '');
    doc.head.appendChild(link);
    preconnected.add(parsed.origin);
    return true;
  } catch {
    return false;
  }
}

/** 播放地址可能是服务器改写的代理地址，先还原成原始 m3u8 地址再预连接 */
export function preconnectManifest(playUrl: string | undefined | null) {
  return preconnectUrl(
    (playUrl && extractDirectManifestUrl(playUrl)) || playUrl,
  );
}

/** 测试用：清空去重记录 */
export function resetPreconnectedForTest() {
  preconnected.clear();
}
