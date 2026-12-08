/**
 * 封面图片的服务端磁盘缓存 + 下载（仅服务端）。
 * 文件名是原图 URL 的 sha256；文件内容 = 一行 JSON 头（content-type、写入时间）+ 换行 + 图片字节，
 * 单文件写入，用「临时文件 + rename」保证读到的要么是旧的完整文件要么是新的完整文件。
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  BlockedUrlError,
  guardedFetch,
  isPublicHttpUrl,
} from '@/lib/url-guard';

export const IMAGE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_DOWNLOAD_TIMEOUT_MS = 15000;
const DEFAULT_MAX_CACHE_MB = 500;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const SWEEP_BYTES_TRIGGER = 50 * 1024 * 1024;
const STALE_TMP_MS = 60 * 60 * 1000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

export class ImageFetchError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = 'ImageFetchError';
  }
}

export interface CachedImage {
  buffer: Buffer;
  contentType: string;
}

// ---- 纯函数 ----

export function imageCacheKey(url: string): string {
  return createHash('sha256').update(url).digest('hex');
}

export function isCacheExpired(
  storedAt: number,
  now = Date.now(),
  ttlMs = IMAGE_CACHE_TTL_MS,
): boolean {
  return !Number.isFinite(storedAt) || now - storedAt >= ttlMs;
}

/** 超过总大小上限时，按 mtime 从旧到新挑出要删的文件。 */
export function pickEvictions<T extends { size: number; mtimeMs: number }>(
  entries: T[],
  maxBytes: number,
): T[] {
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  const evicted: T[] = [];
  for (const entry of [...entries].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= maxBytes) break;
    evicted.push(entry);
    total -= entry.size;
  }
  return evicted;
}

export function getImageCacheDir(): string {
  return (
    process.env.IMAGE_CACHE_DIR ||
    (process.env.NODE_ENV === 'production'
      ? '/app/.cache/images'
      : path.join(process.cwd(), '.cache', 'images'))
  );
}

function getMaxCacheBytes(): number {
  const mb = Number(process.env.IMAGE_CACHE_MAX_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_CACHE_MB) * 1048576;
}

// ---- 磁盘缓存 ----

export async function readImageCache(
  url: string,
  now = Date.now(),
): Promise<CachedImage | null> {
  const file = path.join(getImageCacheDir(), imageCacheKey(url));
  try {
    const raw = await fs.readFile(file);
    const split = raw.indexOf(0x0a);
    if (split < 0) return null;
    const header = JSON.parse(raw.subarray(0, split).toString('utf8')) as {
      contentType?: string;
      storedAt?: number;
    };
    if (!header.contentType || isCacheExpired(header.storedAt ?? NaN, now)) {
      return null;
    }
    // 命中就刷新 mtime，淘汰时按最后访问时间排序。
    fs.utimes(file, new Date(), new Date()).catch(() => undefined);
    return {
      buffer: raw.subarray(split + 1),
      contentType: header.contentType,
    };
  } catch {
    return null;
  }
}

let lastSweepAt = 0;
let bytesSinceSweep = 0;
let sweeping = false;

export async function sweepImageCache(now = Date.now()): Promise<void> {
  const dir = getImageCacheDir();
  const entries: { file: string; size: number; mtimeMs: number }[] = [];
  for (const name of await fs.readdir(dir)) {
    const file = path.join(dir, name);
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) continue;
    const isTmp = name.endsWith('.tmp');
    if (now - stat.mtimeMs >= (isTmp ? STALE_TMP_MS : IMAGE_CACHE_TTL_MS)) {
      await fs.unlink(file).catch(() => undefined);
    } else if (!isTmp) {
      entries.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  for (const entry of pickEvictions(entries, getMaxCacheBytes())) {
    await fs.unlink(entry.file).catch(() => undefined);
  }
}

function maybeSweep(addedBytes: number): void {
  bytesSinceSweep += addedBytes;
  const now = Date.now();
  if (
    sweeping ||
    (now - lastSweepAt < SWEEP_INTERVAL_MS &&
      bytesSinceSweep < SWEEP_BYTES_TRIGGER)
  ) {
    return;
  }
  sweeping = true;
  lastSweepAt = now;
  bytesSinceSweep = 0;
  sweepImageCache(now)
    .catch(() => undefined)
    .finally(() => {
      sweeping = false;
    });
}

export async function writeImageCache(
  url: string,
  image: CachedImage,
): Promise<void> {
  const dir = getImageCacheDir();
  const file = path.join(dir, imageCacheKey(url));
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.mkdir(dir, { recursive: true });
    const header = JSON.stringify({
      contentType: image.contentType,
      storedAt: Date.now(),
    });
    await fs.writeFile(
      tmp,
      Buffer.concat([Buffer.from(`${header}\n`), image.buffer]),
    );
    await fs.rename(tmp, file);
    maybeSweep(image.buffer.length);
  } catch {
    // 缓存目录不可写时不影响响应，只是没有缓存。
    await fs.unlink(tmp).catch(() => undefined);
  }
}

// ---- 下载 ----

async function readLimited(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ImageFetchError('Image is too large', 413);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** 下载一张图：只收 image/*（不含 svg），最大 5MB，整体 15 秒超时；失败抛 ImageFetchError。 */
export async function downloadImage(url: string): Promise<CachedImage> {
  if (!isPublicHttpUrl(url)) {
    throw new ImageFetchError('Invalid image URL', 400);
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    IMAGE_DOWNLOAD_TIMEOUT_MS,
  );
  try {
    const response = await guardedFetch(url, {
      signal: controller.signal,
      headers: {
        Referer: 'https://movie.douban.com/',
        'User-Agent': USER_AGENT,
        Accept:
          'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      },
    });

    if (!response.ok) {
      response.body?.cancel().catch(() => undefined);
      throw new ImageFetchError(
        `Upstream image request failed: ${response.status}`,
        502,
      );
    }

    const contentType = (response.headers.get('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    // svg 可以带脚本，从本站域名直接打开会变成 XSS，不当作图片代理。
    if (!contentType.startsWith('image/') || contentType === 'image/svg+xml') {
      response.body?.cancel().catch(() => undefined);
      throw new ImageFetchError('Upstream response is not an image', 415);
    }

    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > IMAGE_MAX_BYTES) {
      response.body?.cancel().catch(() => undefined);
      throw new ImageFetchError('Image is too large', 413);
    }
    if (!response.body) {
      throw new ImageFetchError('Image response has no body', 502);
    }

    const buffer = await readLimited(response.body, IMAGE_MAX_BYTES);
    if (buffer.length === 0) {
      throw new ImageFetchError('Image response is empty', 502);
    }
    return { buffer, contentType };
  } catch (error) {
    if (error instanceof ImageFetchError) throw error;
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ImageFetchError('Image proxy timeout', 504);
    }
    if (error instanceof BlockedUrlError) {
      throw new ImageFetchError(error.message, 400);
    }
    throw new ImageFetchError(
      error instanceof Error ? error.message : 'Error fetching image',
      502,
    );
  } finally {
    clearTimeout(timeout);
  }
}

const inflight = new Map<string, Promise<CachedImage>>();

/** 先查磁盘缓存，没有再下载并写入；同一张图并发请求只下载一次。 */
export async function fetchImageCached(
  url: string,
): Promise<CachedImage & { cacheHit: boolean }> {
  const cached = await readImageCache(url);
  if (cached) return { ...cached, cacheHit: true };

  let pending = inflight.get(url);
  if (!pending) {
    pending = downloadImage(url).then(async (image) => {
      await writeImageCache(url, image);
      return image;
    });
    inflight.set(url, pending);
    const clear = () => inflight.delete(url);
    pending.then(clear, clear);
  }
  return { ...(await pending), cacheHit: false };
}
