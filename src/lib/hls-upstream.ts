import { normalizeHeaderUrl } from './proxy-security';
import { PublicHttpError } from './public-http-queue';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

// public-http reduces the Referer to an origin. Trying a directory and the
// root of the same site is the same request on the wire.
export function mediaContexts(
  url: string,
  explicit: string | undefined,
  ua: string,
) {
  const target = normalizeHeaderUrl(url);
  const origin = target ? new URL(target).origin + '/' : undefined;
  const referer = normalizeHeaderUrl(explicit) || origin;
  const attempts = [{ referer, userAgent: ua, includeOrigin: true }];
  if (origin && referer && new URL(referer).origin !== new URL(origin).origin) {
    attempts.push({ referer: origin, userAgent: ua, includeOrigin: true });
  } else if (referer) {
    attempts.push({ referer, userAgent: DESKTOP_UA, includeOrigin: false });
  }
  if (referer)
    attempts.push({
      referer: undefined,
      userAgent: DESKTOP_UA,
      includeOrigin: false,
    });
  return attempts;
}

export function mediaBudget(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  return () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new PublicHttpError('timeout');
    return remaining;
  };
}

export function shouldRetryUpstreamStatus(status: number) {
  return status === 401 || status === 403;
}
