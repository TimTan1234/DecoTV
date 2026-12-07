/* DecoTV 最小 Service Worker：只缓存静态资源，页面离线时回退到 /offline.html。
 * 绝不缓存视频、m3u8、ts 分片、/api/ 以及 Next 的 RSC 请求。
 * 修改缓存策略时请同步提升 VERSION，activate 时会清理旧缓存。 */
const VERSION = 'v1';
const STATIC_CACHE = `decotv-static-${VERSION}`;
const OFFLINE_URL = '/offline.html';
// 运行时缓存条目上限，超出后从最旧的开始删除（不删除离线兜底页）
const MAX_RUNTIME_ENTRIES = 150;

// 可以 cache-first 的静态资源路径（构建产物带 hash，图标极少变化）
const STATIC_PREFIXES = ['/_next/static/', '/icons/'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => cache.addAll([OFFLINE_URL]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('decotv-') && key !== STATIC_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // 只处理同源 GET；Range 请求（视频拖动）和 RSC 请求一律放行给浏览器
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.headers.has('range')) return;
  if (request.headers.has('rsc') || url.searchParams.has('_rsc')) return;
  if (url.pathname.startsWith('/api/')) return;
  if (request.destination === 'video' || request.destination === 'audio') {
    return;
  }

  if (STATIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
    event.respondWith(cacheFirst(request));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() =>
        caches.match(OFFLINE_URL).then((cached) => cached || Response.error()),
      ),
    );
  }
});

function cacheFirst(request) {
  return caches.open(STATIC_CACHE).then((cache) =>
    cache.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok && response.type === 'basic') {
          cache.put(request, response.clone()).then(() => trimCache(cache));
        }
        return response;
      });
    }),
  );
}

function trimCache(cache) {
  return cache.keys().then((keys) => {
    const runtimeKeys = keys.filter(
      (key) => new URL(key.url).pathname !== OFFLINE_URL,
    );
    // keys() 按插入顺序返回，前面的最旧
    return Promise.all(
      runtimeKeys
        .slice(0, Math.max(0, runtimeKeys.length - MAX_RUNTIME_ENTRIES))
        .map((key) => cache.delete(key)),
    );
  });
}
