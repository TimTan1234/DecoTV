import { fetchPublicHttp, resolvePublicTarget } from './public-http';
import type { HttpLane } from './public-http-queue';

export function normalizeHeaderUrl(
  value: string | null | undefined,
): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    )
      return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export async function validateProxyTargetUrl(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  return (
    await resolvePublicTarget(
      rawUrl,
      AbortSignal.any([AbortSignal.timeout(4000), ...(signal ? [signal] : [])]),
    )
  ).url.href;
}

export async function fetchWithValidatedRedirects(
  rawUrl: string,
  init: RequestInit,
  options: {
    timeoutMs: number;
    maxRedirects?: number;
    maxBytes?: number;
    lane?: HttpLane;
  },
): Promise<Response> {
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD')
    throw new Error('Unsupported upstream method');
  return fetchPublicHttp(rawUrl, {
    ...options,
    lane: options.lane ?? 'recovery',
    maxBytes: options.maxBytes ?? 2 * 1024 * 1024,
    signal: init.signal ?? undefined,
    method: init.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: init.headers,
    contextHeaders: true,
    mediaBackoff: true,
    stream: true,
  });
}
