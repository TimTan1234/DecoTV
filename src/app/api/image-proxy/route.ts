import { NextResponse } from 'next/server';

import { fetchImageCached, ImageFetchError } from '@/lib/image-cache';

export const runtime = 'nodejs';

const IMAGE_CACHE_SECONDS = 2592000;

function jsonError(error: string, status: number, details?: string) {
  return NextResponse.json({ error, details }, { status });
}

// OrionTV 兼容接口
export async function GET(request: Request) {
  const imageUrl = new URL(request.url).searchParams.get('url');

  if (!imageUrl) {
    return jsonError('Missing image URL', 400);
  }

  try {
    const image = await fetchImageCached(imageUrl);
    return new Response(new Uint8Array(image.buffer), {
      status: 200,
      headers: {
        'Content-Type': image.contentType,
        'Cache-Control': `public, max-age=${IMAGE_CACHE_SECONDS}, immutable`,
        'X-Content-Type-Options': 'nosniff',
        'X-Image-Cache': image.cacheHit ? 'HIT' : 'MISS',
      },
    });
  } catch (error) {
    if (error instanceof ImageFetchError) {
      return jsonError(
        error.status === 400 ? 'Invalid image URL' : error.message,
        error.status,
        error.status === 400 ? error.message : undefined,
      );
    }
    return jsonError(
      'Error fetching image',
      502,
      error instanceof Error ? error.message : undefined,
    );
  }
}
