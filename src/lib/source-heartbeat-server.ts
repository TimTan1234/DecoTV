import { fetchPublicHttp } from './public-http';
import {
  probeVideoSource,
  type SourceProbeFn,
  type VideoSourceEntry,
} from './source-heartbeat';

export function trustedCmsOrigin(
  source: Pick<
    VideoSourceEntry,
    'api' | 'from' | 'addedByPool' | 'tvboxManaged' | 'subscriptionManaged'
  >,
) {
  if (source.tvboxManaged || source.subscriptionManaged || source.addedByPool)
    return undefined;
  try {
    return new URL(source.api).origin;
  } catch {
    return undefined;
  }
}

export function createServerSourceProbe(
  allowTrustedOrigins: boolean,
): SourceProbeFn {
  return (source, timeoutMs = 8000) => {
    const trustedOrigin = allowTrustedOrigins
      ? trustedCmsOrigin(source)
      : undefined;
    return probeVideoSource(source, timeoutMs, {
      cms: (url, init) =>
        fetchPublicHttp(url, {
          lane: 'maintenance',
          headers: init?.headers,
          signal: init?.signal ?? undefined,
          timeoutMs,
          maxBytes: 2 * 1024 * 1024,
          trustedOrigin,
        }),
      media: (url, init) =>
        fetchPublicHttp(url, {
          lane: 'maintenance',
          headers: init?.headers,
          signal: init?.signal ?? undefined,
          timeoutMs: Math.max(timeoutMs, 8000),
          maxBytes: new Headers(init?.headers).has('range')
            ? 32 * 1024 * 1024
            : 2 * 1024 * 1024,
          stream: true,
          trustedOrigin,
        }),
    });
  };
}
