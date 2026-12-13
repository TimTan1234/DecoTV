// 纯 URL 工具，不依赖 Node API，服务器和浏览器共用

export function getBaseUrl(m3u8Url: string): string {
  try {
    const url = new URL(m3u8Url);
    // RFC 3986 base: the playlist's directory, as the browser resolves it.
    // Extensionless playlists (signed Bridge/CDN addresses such as
    // /play/abc?token=x) must not gain a trailing segment.
    url.pathname = url.pathname.substring(0, url.pathname.lastIndexOf('/') + 1);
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
