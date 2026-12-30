import { lookup } from 'node:dns/promises';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

import { mediaBackoffSeconds, recordMediaLimit } from './media-backoff';
import {
  acquireMediaHost,
  createHttpLane,
  HTTP_LANES,
  type HttpLane,
  prefetchEnabled,
  PublicHttpError,
} from './public-http-queue';
import { isPrivateAddress, isPublicHttpUrl } from './url-guard';

export { PublicHttpError } from './public-http-queue';

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

function blocked(address: string) {
  // Deny IPv6 transition/translation and special-use ranges along with local addresses.
  const canonical =
    isIP(address) === 6
      ? new URL(`http://[${address}]/`).hostname.slice(1, -1)
      : address;
  return (
    isPrivateAddress(canonical) ||
    /^(?:192\.0\.|198\.(?:18|19)\.|168\.63\.129\.16$|192\.88\.99\.)/.test(
      canonical,
    ) ||
    (isIP(canonical) === 6 &&
      (!/^[23]/.test(canonical) ||
        /^(?:2002:|2001:(?:0:|:|db8:|10:|20:))/.test(canonical)))
  );
}

export async function resolvePublicTarget(
  raw: string,
  signal?: AbortSignal,
  trustedOrigin?: string,
) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PublicHttpError('unsafe');
  }
  const trusted = url.origin === trustedOrigin;
  if (
    (!trusted && !isPublicHttpUrl(raw)) ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new PublicHttpError('unsafe');
  url.hash = '';
  const host = hostname(url);
  if (host.replace(/\.$/, '').toLowerCase() === 'metadata.google.internal')
    throw new PublicHttpError('unsafe');
  signal?.throwIfAborted();
  const family = isIP(host);
  const addresses = family
    ? [{ address: host, family }]
    : await new Promise<Array<{ address: string; family: number }>>(
        (resolve, reject) => {
          const onAbort = () => reject(signal?.reason);
          signal?.addEventListener('abort', onAbort, { once: true });
          lookup(host, { all: true })
            .then(resolve, reject)
            .finally(() => {
              signal?.removeEventListener('abort', onAbort);
            });
        },
      );
  if (!addresses.length) throw new PublicHttpError('network');
  if (
    addresses.some(({ address }) =>
      trusted
        ? /^(?:169\.254\.|168\.63\.129\.16$|100\.100\.100\.200$|fd00:ec2::254$)/i.test(
            address,
          )
        : blocked(address),
    )
  )
    throw new PublicHttpError('unsafe');
  return {
    url,
    address: addresses.find((record) => record.family === 4) || addresses[0],
  };
}

const safeHeaders = new Set([
  'accept',
  'accept-language',
  'user-agent',
  'range',
]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const globalHttp = globalThis as typeof globalThis & {
  decotvPublicHttpLanes?: Record<HttpLane, ReturnType<typeof createHttpLane>>;
};
const lanes = (globalHttp.decotvPublicHttpLanes ??= Object.fromEntries(
  Object.entries(HTTP_LANES).map(([name, capacity]) => [
    name,
    createHttpLane(capacity.active, capacity.waiting),
  ]),
) as Record<HttpLane, ReturnType<typeof createHttpLane>>);

function limitBytes(max: number) {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > max) done(new PublicHttpError('limit'));
      else done(null, chunk);
    },
  });
}

export async function fetchPublicHttp(
  raw: string,
  options: {
    signal?: AbortSignal;
    lane?: HttpLane;
    timeoutMs: number;
    maxBytes: number;
    maxWireBytes?: number;
    maxRedirects?: number;
    headers?: RequestInit['headers'];
    method?: 'GET' | 'HEAD';
    contextHeaders?: boolean;
    mediaBackoff?: boolean;
    trustedOrigin?: string;
    trustedPath?: string;
    trustedQuery?: string;
    stream?: boolean;
  },
): Promise<Response> {
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([deadline, options.signal])
    : deadline;
  const headers: Record<string, string> = {
    'accept-encoding': 'gzip, deflate, br',
  };
  const sourceHeaders = new Headers(options.headers);
  sourceHeaders.forEach((value, key) => {
    if (safeHeaders.has(key)) headers[key] = value;
  });
  let release: (() => void) | undefined;
  let releaseHost: (() => void) | undefined;
  const finish = () => {
    releaseHost?.();
    release?.();
  };
  let streaming = false;
  const failure = (error: unknown) => {
    if (
      options.signal?.aborted &&
      options.signal.reason?.name !== 'TimeoutError'
    )
      return new PublicHttpError('cancelled');
    if (error instanceof PublicHttpError && error.code === 'overloaded')
      return error;
    if (deadline.aborted || options.signal?.reason?.name === 'TimeoutError')
      return new PublicHttpError('timeout');
    return error instanceof PublicHttpError
      ? error
      : new PublicHttpError('network');
  };
  try {
    release = await lanes[options.lane ?? 'interactive'](signal);
    signal.throwIfAborted();
    let current = raw;
    let origin: string | undefined;
    for (let hop = 0; hop <= (options.maxRedirects ?? 3); hop++) {
      const { url, address } = await resolvePublicTarget(
        current,
        signal,
        options.trustedPath &&
          (new URL(current).pathname !== options.trustedPath ||
            new URL(current).search !== options.trustedQuery)
          ? undefined
          : options.trustedOrigin,
      );
      origin ??= url.origin;
      const requestHeaders = { ...headers };
      if (options.contextHeaders && origin === url.origin) {
        // Context headers come from existing media routes, never a subscription.
        for (const name of ['referer', 'origin']) {
          const value = sourceHeaders.get(name);
          if (value) {
            try {
              const context = new URL(value);
              if (
                !['http:', 'https:'].includes(context.protocol) ||
                context.username ||
                context.password
              )
                continue;
              requestHeaders[name] =
                context.origin + (name === 'referer' ? '/' : '');
            } catch {
              // Discard malformed context headers.
            }
          }
        }
      }
      if (
        options.lane === 'prefetch' ||
        (options.lane === 'media' && prefetchEnabled())
      ) {
        releaseHost = await acquireMediaHost(
          url.hostname,
          options.lane === 'prefetch',
          signal,
        );
      }
      // Check again for each redirect, *after* any wait for a connection.
      if (options.mediaBackoff) {
        const wait = mediaBackoffSeconds(url.hostname);
        if (wait)
          return new Response(null, {
            status: 429,
            headers: { 'Retry-After': String(wait) },
          });
      }
      const message = await new Promise<IncomingMessage>((resolve, reject) => {
        const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
        const requestOptions = {
          agent: false,
          autoSelectFamily: false,
          method: options.method ?? 'GET',
          headers: requestHeaders,
          signal,
          lookup: ((_host, _options, callback) =>
            callback(
              null,
              address.address,
              address.family,
            )) as import('node:net').LookupFunction,
        };
        const outgoing = request(url, requestOptions, resolve);
        outgoing.once('error', reject);
        outgoing.end();
      });
      const status = message.statusCode || 502;
      if (redirectStatuses.has(status) && message.headers.location) {
        message.destroy();
        releaseHost?.();
        releaseHost = undefined;
        try {
          current = new URL(message.headers.location, url).href;
        } catch {
          throw new PublicHttpError('redirect');
        }
        continue;
      }
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(message.headers))
        if (typeof value === 'string' && name !== 'set-cookie')
          responseHeaders.set(name, value);
      if (options.mediaBackoff && status === 429) {
        const wait = recordMediaLimit(
          url.hostname,
          responseHeaders.get('retry-after'),
        );
        responseHeaders.set('Retry-After', String(wait));
      }
      const declared = Number(responseHeaders.get('content-length'));
      const maxWire = options.maxWireBytes ?? options.maxBytes;
      const noBody =
        options.method === 'HEAD' ||
        status === 204 ||
        status === 205 ||
        status === 304 ||
        status >= 400;
      let body: ReadableStream<Uint8Array<ArrayBuffer>> | null = null;
      if (noBody) {
        message.destroy();
      } else {
        const encoding = responseHeaders.get('content-encoding')?.toLowerCase();
        const decompress =
          encoding === 'gzip'
            ? createGunzip()
            : encoding === 'deflate'
              ? createInflate()
              : encoding === 'br'
                ? createBrotliDecompress()
                : undefined;
        if (encoding && encoding !== 'identity' && !decompress) {
          message.destroy();
          throw new PublicHttpError('encoding');
        }
        if (declared > maxWire) {
          message.destroy();
          throw new PublicHttpError('limit');
        }
        const output = new PassThrough();
        const streams = [
          message,
          limitBytes(maxWire),
          ...(decompress ? [decompress] : []),
          limitBytes(options.maxBytes),
          output,
        ];
        streaming = true;
        void pipeline(streams, { signal })
          .catch(() => undefined)
          .finally(finish);
        const reader = (
          Readable.toWeb(output) as ReadableStream<Uint8Array<ArrayBuffer>>
        ).getReader();
        body = new ReadableStream({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) controller.close();
              else controller.enqueue(chunk.value);
            } catch (error) {
              controller.error(failure(error));
            }
          },
          cancel: (reason) => reader.cancel(reason),
        });
        if (decompress) {
          responseHeaders.delete('content-encoding');
          responseHeaders.delete('content-length');
        }
      }
      const payload =
        body && !options.stream ? await new Response(body).arrayBuffer() : body;
      const response = new Response(payload, {
        status,
        headers: responseHeaders,
      });
      Object.defineProperty(response, 'url', { value: url.href });
      return response;
    }
    throw new PublicHttpError('redirect');
  } catch (error) {
    throw failure(error);
  } finally {
    if (!streaming) finish();
  }
}
