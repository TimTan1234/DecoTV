// 纯 URL 工具，不依赖 Node API，服务器和浏览器共用

export function getBaseUrl(m3u8Url: string): string {
  try {
    const url = new URL(m3u8Url);
    if (url.pathname.endsWith('.m3u8')) {
      url.pathname = url.pathname.substring(
        0,
        url.pathname.lastIndexOf('/') + 1,
      );
    } else if (!url.pathname.endsWith('/')) {
      url.pathname += '/';
    }
    return url.protocol + '//' + url.host + url.pathname;
  } catch {
    return m3u8Url.endsWith('/') ? m3u8Url : m3u8Url + '/';
  }
}

export function resolveUrl(baseUrl: string, relativePath: string): string {
  try {
    if (
      relativePath.startsWith('http://') ||
      relativePath.startsWith('https://')
    ) {
      return relativePath;
    }
    if (relativePath.startsWith('//')) {
      const baseUrlObj = new URL(baseUrl);
      return `${baseUrlObj.protocol}${relativePath}`;
    }
    const baseUrlObj = new URL(baseUrl);
    return new URL(relativePath, baseUrlObj).href;
  } catch {
    const base = baseUrl.endsWith('/')
      ? baseUrl
      : baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1);
    return relativePath.startsWith('/') ? relativePath : base + relativePath;
  }
}
