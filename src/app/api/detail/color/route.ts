import { createRequire } from 'module';
import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import {
  isAllowedDoubanPosterUrl,
  pickAccentColor,
  rgbToHex,
} from '@/lib/detail-color';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface SharpPipeline {
  resize: (
    width: number,
    height: number,
    options?: { fit?: string },
  ) => SharpPipeline;
  removeAlpha: () => SharpPipeline;
  raw: () => SharpPipeline;
  toBuffer: () => Promise<Buffer>;
  stats: () => Promise<{ channels?: Array<{ mean: number }> }>;
}

interface SharpLike {
  (input: Buffer): SharpPipeline;
}

const COLOR_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COLOR_CACHE_MAX_SIZE = 500;
const FETCH_TIMEOUT_MS = 6000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const colorCache = new Map<string, { color: string; expiresAt: number }>();
let cachedSharp: SharpLike | null | undefined;

function loadSharp(): SharpLike | null {
  if (cachedSharp !== undefined) return cachedSharp;

  const tryRequire = (
    req: ReturnType<typeof createRequire>,
  ): SharpLike | null => {
    try {
      const mod = req('sharp');
      return (mod?.default || mod) as SharpLike;
    } catch {
      return null;
    }
  };

  try {
    const localRequire = createRequire(import.meta.url);
    const direct = tryRequire(localRequire);
    if (direct) {
      cachedSharp = direct;
      return direct;
    }

    const nextPkgPath = localRequire.resolve('next/package.json');
    const viaNext = tryRequire(createRequire(nextPkgPath));
    cachedSharp = viaNext;
    return viaNext;
  } catch {
    cachedSharp = null;
    return null;
  }
}

function getCachedColor(url: string): string | null {
  const entry = colorCache.get(url);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    colorCache.delete(url);
    return null;
  }
  return entry.color;
}

function setCachedColor(url: string, color: string): void {
  if (colorCache.has(url)) {
    colorCache.delete(url);
  } else if (colorCache.size >= COLOR_CACHE_MAX_SIZE) {
    const oldest = colorCache.keys().next().value;
    if (oldest !== undefined) {
      colorCache.delete(oldest);
    }
  }
  colorCache.set(url, { color, expiresAt: Date.now() + COLOR_CACHE_TTL_MS });
}

async function fetchDoubanImageBuffer(url: string): Promise<Buffer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    let currentUrl = url;
    for (let redirectCount = 0; redirectCount < 3; redirectCount += 1) {
      const res = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: {
          Referer: 'https://movie.douban.com/',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) return null;
        const resolved = new URL(location, currentUrl).toString();
        if (!isAllowedDoubanPosterUrl(resolved)) {
          return null;
        }
        currentUrl = resolved;
        continue;
      }

      if (!res.ok) return null;

      const contentLength = Number(res.headers.get('content-length') || '0');
      if (contentLength > MAX_IMAGE_BYTES) return null;

      const arrayBuffer = await res.arrayBuffer();
      if (
        arrayBuffer.byteLength === 0 ||
        arrayBuffer.byteLength > MAX_IMAGE_BYTES
      ) {
        return null;
      }

      return Buffer.from(arrayBuffer);
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rawUrl = request.nextUrl.searchParams.get('url')?.trim() || '';
  if (!isAllowedDoubanPosterUrl(rawUrl)) {
    return NextResponse.json(
      { error: '只允许 https 的 *.doubanio.com 图片地址' },
      { status: 400 },
    );
  }

  const responseHeaders = {
    'Cache-Control': 'private, max-age=86400',
  };

  const cached = getCachedColor(rawUrl);
  if (cached) {
    return NextResponse.json(
      { color: cached },
      { status: 200, headers: responseHeaders },
    );
  }

  const sharp = loadSharp();
  if (!sharp) {
    return NextResponse.json({ color: null }, { status: 200 });
  }

  const buffer = await fetchDoubanImageBuffer(rawUrl);
  if (!buffer) {
    return NextResponse.json({ color: null }, { status: 200 });
  }

  try {
    // 先挑有饱和度的主色；整张图偏灰黑时退回整体平均色
    const pixels = await sharp(buffer)
      .resize(48, 48, { fit: 'inside' })
      .removeAlpha()
      .raw()
      .toBuffer();
    let hex = pickAccentColor(pixels);
    if (!hex) {
      const stats = await sharp(buffer).stats();
      if (stats.channels && stats.channels.length >= 3) {
        hex = rgbToHex(
          stats.channels[0].mean,
          stats.channels[1].mean,
          stats.channels[2].mean,
        );
      }
    }

    if (hex) {
      setCachedColor(rawUrl, hex);
    }

    return NextResponse.json(
      { color: hex },
      { status: 200, headers: responseHeaders },
    );
  } catch {
    return NextResponse.json({ color: null }, { status: 200 });
  }
}
