import { createHash } from 'node:crypto';

import { bridgeApi, BridgeError } from './bridge-client';
import {
  bridgeScope,
  identityTag,
  noteBridgeStage,
  parseBridgeEpisodeReference,
  referenceMatchesSite,
  verifyBridgeEpisode,
} from './source-adapters';
import type { ApiSite } from '../config';
import type { PlaybackUrlResolution } from '../playback-url-resolver';
import { isLikelyHlsUrl } from '../player/hls-url';
import { findApiSite } from '../search-expansion';
import { isPublicHttpUrl } from '../url-guard';

/**
 * On-demand resolution of Bridge episode references into media addresses.
 *
 * The server owns the only cache of short-lived Bridge media addresses. It is
 * keyed per user, source, Bridge revision and identity, video, line and
 * episode. TTL is the upstream expiry minus clock skew, capped locally;
 * unknown expiry gets a short TTL. Concurrent requests share one in-flight
 * Bridge call, and a forced refresh right after another refresh reuses it.
 */

const PLAY_TIMEOUT_MS = 8000;
const MAX_TTL_MS = 5 * 60_000;
const UNKNOWN_TTL_MS = 60_000;
const CLOCK_SKEW_MS = 30_000;
const MAX_ENTRIES = 2000;

type Media = {
  url: string;
  mediaType: 'hls' | 'file';
  referer?: string;
  expiresAt: number;
  /** Opaque monotonic version token identifying this minted address. */
  version: string;
};
type Entry = { media: Media; expires: number; minted: number };
type RevocationCode = 'not-approved' | 'reference-stale';
type InFlightRecord = {
  key: string;
  refreshKey?: string;
  gen: number;
  revokedCode?: RevocationCode;
  promise: Promise<Media>;
};
type ResolveContext = {
  source: string;
  revision: number;
  tag: string;
  auto: boolean;
  revokedCode?: RevocationCode;
  autoRevoked: boolean;
};
const globalCache = globalThis as typeof globalThis & {
  decotvBridgePlaybackV2?: {
    entries: Map<string, Entry>;
    pending: Map<string, Promise<Media>>;
    refreshPending: Map<string, Promise<Media>>;
    generation: Map<string, number>;
    inFlight: Set<InFlightRecord>;
    activeResolves: Set<ResolveContext>;
    seq: number;
  };
};
const cache = (globalCache.decotvBridgePlaybackV2 ??= {
  entries: new Map(),
  pending: new Map(),
  refreshPending: new Map(),
  generation: new Map(),
  inFlight: new Set(),
  activeResolves: new Set(),
  seq: 0,
});
cache.refreshPending ??= new Map();
cache.generation ??= new Map();
cache.inFlight ??= new Set();
cache.activeResolves ??= new Set();
cache.seq ??= 0;

const ERRORS: Record<string, string> = {
  'unsupported-headers': 'Bridge 媒体需要暂不支持的请求头或凭据',
  'unsupported-media': 'Bridge 返回了暂不支持的媒体类型或二次解析结果',
  'unsafe-media': 'Bridge 返回的媒体地址不安全',
  expired: 'Bridge 返回的媒体地址已过期',
  timeout: 'Bridge 解析超时',
  unavailable: 'Bridge 暂不可用',
  'not-approved': 'Bridge 站点未批准',
  'invalid-reference': 'Bridge 集数引用无效',
  'reference-stale': 'Bridge 集数引用属于旧版本，请重新打开影片',
  'reference-missing': 'Bridge 详情中已不存在该集',
  'identity-mismatch': 'Bridge 插件或配置已变更，需要重新批准',
  'revision-mismatch': 'Bridge 插件或配置已变更，需要重新批准',
  'auto-not-allowed': 'Bridge 站点未允许参与自动换源',
};

export type ForgetBridgeScope = {
  revision?: number;
  identity?: string;
  autoRecovery?: boolean;
};

function keyMatchesKeep(
  key: string,
  keep?: Set<string>,
  scope?: ForgetBridgeScope,
): boolean {
  if (!keep) return false;
  try {
    const parts = JSON.parse(key) as [string, string, number, string];
    const [, source, revision, identity] = parts;
    if (!keep.has(source)) return false;
    if (scope?.revision !== undefined && revision !== scope.revision)
      return false;
    if (scope?.identity !== undefined && identity !== scope.identity)
      return false;
    return true;
  } catch {
    return false;
  }
}

function keyInvalidationCode(
  key: string,
  keep?: Set<string>,
): 'not-approved' | 'reference-stale' {
  if (!keep) return 'not-approved';
  try {
    const parts = JSON.parse(key) as [string, string, number, string];
    return keep.has(parts[1]) ? 'reference-stale' : 'not-approved';
  } catch {
    return 'not-approved';
  }
}

function hasActiveInFlight(key: string): boolean {
  if (cache.pending.has(key)) return true;
  for (const record of cache.inFlight) {
    if (record.key === key && !record.revokedCode) return true;
  }
  return false;
}

function releaseGenerationIfUnused(key: string) {
  if (!cache.entries.has(key) && !hasActiveInFlight(key)) {
    cache.generation.delete(key);
  }
}

/**
 * Drop media cache entries and invalidate all active/in-flight resolve
 * lifecycles for revoked, disabled, or identity/revision-superseded sources.
 */
export function forgetBridgeMedia(
  keep?: Set<string>,
  scope?: ForgetBridgeScope,
) {
  for (const key of cache.entries.keys()) {
    if (!keyMatchesKeep(key, keep, scope)) {
      cache.entries.delete(key);
      cache.generation.delete(key);
    }
  }
  for (const key of cache.pending.keys()) {
    if (!keyMatchesKeep(key, keep, scope)) {
      cache.pending.delete(key);
      cache.generation.delete(key);
    }
  }
  for (const refreshKey of cache.refreshPending.keys()) {
    let baseKey = '';
    try {
      baseKey = (JSON.parse(refreshKey) as [string, string])[0];
    } catch {
      baseKey = '';
    }
    if (!baseKey || !keyMatchesKeep(baseKey, keep, scope)) {
      cache.refreshPending.delete(refreshKey);
      if (baseKey) cache.generation.delete(baseKey);
    }
  }
  for (const record of cache.inFlight) {
    if (!keyMatchesKeep(record.key, keep, scope)) {
      const code = keyInvalidationCode(record.key, keep);
      if (code === 'not-approved' || !record.revokedCode) {
        record.revokedCode = code;
      }
      cache.generation.delete(record.key);
    }
  }
  const scopeTag =
    scope?.identity !== undefined ? identityTag(scope.identity) : undefined;
  for (const ctx of cache.activeResolves) {
    if (!keep || !keep.has(ctx.source)) {
      ctx.revokedCode = 'not-approved';
      continue;
    }
    if (
      (scope?.revision !== undefined && ctx.revision !== scope.revision) ||
      (scopeTag !== undefined && ctx.tag !== scopeTag)
    ) {
      if (!ctx.revokedCode) {
        ctx.revokedCode = 'reference-stale';
      }
      continue;
    }
    if (scope?.autoRecovery === false && ctx.auto) {
      ctx.autoRevoked = true;
    }
  }
  for (const key of cache.generation.keys()) {
    if (!keyMatchesKeep(key, keep, scope)) {
      cache.generation.delete(key);
    }
  }
}

function prune(now: number) {
  if (cache.entries.size >= MAX_ENTRIES) {
    for (const [key, entry] of cache.entries) {
      if (entry.expires <= now) {
        cache.entries.delete(key);
        releaseGenerationIfUnused(key);
      }
    }
    for (const key of cache.entries.keys()) {
      if (cache.entries.size < MAX_ENTRIES) break;
      cache.entries.delete(key);
      releaseGenerationIfUnused(key);
    }
  }
  if (cache.generation.size > MAX_ENTRIES) {
    for (const key of cache.generation.keys()) {
      if (cache.generation.size <= MAX_ENTRIES) break;
      releaseGenerationIfUnused(key);
    }
  }
}

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal) {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Browser-like User-Agent values are what the browser or our proxy already sends. */
const BROWSER_UA = /^Mozilla\/5\.0 \(/;

/**
 * Header allow-list. Referer can be honoured through the signed HLS proxy;
 * browser-like User-Agent values need no override. Some HLS plugins also
 * supply an optional Origin. Accept only an HTTP(S) origin (optional final
 * slash) and discard it before caching. Reject all other headers.
 */
export function mediaHeaderPolicy(
  raw: unknown,
  mediaType: 'hls' | 'file',
): { referer?: string } {
  let headers = raw;
  if (typeof headers === 'string') {
    if (!headers.trim()) headers = {};
    else
      try {
        headers = JSON.parse(headers);
      } catch {
        throw new BridgeError('unsupported-headers', 'play');
      }
  }
  if (headers === undefined || headers === null) return {};
  if (typeof headers !== 'object' || Array.isArray(headers))
    throw new BridgeError('unsupported-headers', 'play');
  let referer: string | undefined;
  for (const [name, value] of Object.entries(headers)) {
    const header = name.toLowerCase();
    if (typeof value !== 'string' || value.length > 2048)
      throw new BridgeError('unsupported-headers', 'play');
    if (header === 'user-agent' && BROWSER_UA.test(value)) continue;
    if (
      header === 'origin' &&
      mediaType === 'hls' &&
      /^https?:\/\/[^\s/?#@\\]+\/?$/i.test(value) &&
      URL.canParse(value)
    ) {
      continue;
    }
    if (
      header === 'referer' &&
      /^https?:\/\//i.test(value) &&
      URL.canParse(value)
    ) {
      referer = value;
      continue;
    }
    throw new BridgeError('unsupported-headers', 'play');
  }
  if (referer && mediaType === 'file')
    throw new BridgeError('unsupported-headers', 'play');
  return { referer };
}

async function requestMedia(
  site: ApiSite,
  ids: { videoId: string; lineId: string; episodeId: string },
  username: string,
): Promise<Entry> {
  try {
    const raw = await bridgeApi.play(
      {
        ...bridgeScope(site),
        ...ids,
        // Server-generated user scope; the Bridge never sees the account name.
        scope: createHash('sha256')
          .update(`decotv-bridge-scope\n${username}`)
          .digest('hex')
          .slice(0, 32),
      },
      { timeoutMs: PLAY_TIMEOUT_MS },
    );
    const data =
      raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const url = typeof data.url === 'string' ? data.url.trim() : '';
    if (!url || url.length > 4096 || !isPublicHttpUrl(url))
      throw new BridgeError('unsafe-media', 'play');
    const parsed = new URL(url);
    if (parsed.username || parsed.password)
      throw new BridgeError('unsafe-media', 'play');
    const mediaType =
      data.type === 'hls' ? 'hls' : data.type === 'file' ? 'file' : null;
    if (!mediaType) throw new BridgeError('unsupported-media', 'play');
    const { referer } = mediaHeaderPolicy(data.headers, mediaType);
    const now = Date.now();
    const expiresAt =
      typeof data.expiresAt === 'string' ? Date.parse(data.expiresAt) : NaN;
    const ttl = Number.isFinite(expiresAt)
      ? Math.min(MAX_TTL_MS, expiresAt - now - CLOCK_SKEW_MS)
      : UNKNOWN_TTL_MS;
    if (ttl <= 0) throw new BridgeError('expired', 'play');
    noteBridgeStage(site.key, 'play');
    const version = `v${++cache.seq}`;
    return {
      media: {
        // The player picks HLS by URL shape; a fragment hint is never sent
        // upstream and relative segment URIs resolve without it.
        url:
          mediaType === 'hls' && !isLikelyHlsUrl(url)
            ? `${url.split('#')[0]}#.m3u8`
            : url,
        mediaType,
        referer,
        expiresAt: now + ttl,
        version,
      },
      expires: now + ttl,
      minted: now,
    };
  } catch (error) {
    noteBridgeStage(site.key, 'play', error);
    throw error;
  }
}

export type BridgeResolution = PlaybackUrlResolution & {
  /** Bridge only: local cache expiry of the media address (epoch ms). */
  expiresAt?: number;
  /** Opaque version token for the minted media address (used to correlate refreshes). */
  mediaVersion?: string;
  bridgeCode?: string;
};

export type BridgeResolveGuard = {
  /** Synchronous check of in-process revocation, identity/revision or autoRecovery invalidation. */
  check(): BridgeResolution | null;
  /** Async check: verifies guard state AND current user/site permissions via findApiSite(). */
  verify(): Promise<BridgeResolution | null>;
  /** Unregister this lifecycle context from cache.activeResolves (idempotent). */
  release(): void;
  /** Internal context shared with resolveBridgeEpisode() within the same HTTP request. */
  readonly context: ResolveContext | null;
};

function buildBridgeFailure(rawUrl: string, code: string): BridgeResolution {
  return {
    originalUrl: rawUrl,
    resolvedUrl: '',
    mediaType: 'unknown',
    resolved: false,
    error: ERRORS[code] || `Bridge 解析失败（${code}）`,
    bridgeCode: code,
  };
}

/**
 * Create a request-level Bridge approval lifecycle guard spanning an entire
 * HTTP handler (initial site lookup, resolve, config read, probe, refresh and
 * final response generation). Returns null immediately for non-Bridge URLs so
 * native CMS requests incur zero overhead.
 */
export function createBridgeResolveGuard(
  rawUrl: string,
  {
    username,
    origin,
    auto = false,
    source,
  }: {
    username: string;
    origin: string;
    auto?: boolean;
    source?: string;
  },
): BridgeResolveGuard | null {
  const ref = parseBridgeEpisodeReference(rawUrl, origin);
  if (!ref) return null;
  const fail = (code: string) => buildBridgeFailure(rawUrl, code);
  if (!ref.ok || (source && source !== ref.source)) {
    return {
      check: () => fail('invalid-reference'),
      verify: async () => fail('invalid-reference'),
      release: () => undefined,
      context: null,
    };
  }
  const ctx: ResolveContext = {
    source: ref.source,
    revision: ref.revision,
    tag: ref.tag,
    auto,
    revokedCode: undefined,
    autoRevoked: false,
  };
  cache.activeResolves.add(ctx);
  let released = false;
  const check = (): BridgeResolution | null => {
    if (ctx.revokedCode) return fail(ctx.revokedCode);
    if (ctx.autoRevoked) return fail('auto-not-allowed');
    return null;
  };
  const verify = async (): Promise<BridgeResolution | null> => {
    const syncFailure = check();
    if (syncFailure) return syncFailure;
    const currentSite = await findApiSite(ref.source, username);
    const postLookupFailure = check();
    if (postLookupFailure) return postLookupFailure;
    if (!currentSite?.bridgeSourceId) return fail('not-approved');
    if (auto && !currentSite.bridgeAuto) return fail('auto-not-allowed');
    if (!referenceMatchesSite(ref, currentSite)) return fail('reference-stale');
    return null;
  };
  const release = () => {
    if (released) return;
    released = true;
    cache.activeResolves.delete(ctx);
  };
  return { check, verify, release, context: ctx };
}

/** Returns null when `rawUrl` is not a Bridge episode reference. */
export async function resolveBridgeEpisode(
  rawUrl: string,
  {
    username,
    origin,
    signal,
    refresh = false,
    failedVersion,
    auto = false,
    source,
    guard,
  }: {
    username: string;
    origin: string;
    signal?: AbortSignal;
    refresh?: boolean;
    /** Version token of the refused media address being refreshed. */
    failedVersion?: string;
    /** Automatic source selection: refused unless the owner allowed it. */
    auto?: boolean;
    /** Source the caller claims the episode belongs to; must match the reference. */
    source?: string;
    /** Optional HTTP request-level lifecycle guard shared across probe/resolve/episode routes. */
    guard?: BridgeResolveGuard | null;
  },
): Promise<BridgeResolution | null> {
  const ref = parseBridgeEpisodeReference(rawUrl, origin);
  if (!ref) return null;
  const fail = (code: string): BridgeResolution =>
    buildBridgeFailure(rawUrl, code);
  if (!ref.ok || (source && source !== ref.source))
    return fail('invalid-reference');
  // Reuse the outer HTTP request's ResolveContext when provided; otherwise
  // register a standalone context synchronously BEFORE any await.
  const ownsContext = !guard?.context;
  const ctx: ResolveContext = guard?.context ?? {
    source: ref.source,
    revision: ref.revision,
    tag: ref.tag,
    auto,
    revokedCode: undefined,
    autoRevoked: false,
  };
  if (ownsContext) {
    cache.activeResolves.add(ctx);
  }
  const checkContext = (): BridgeResolution | null => {
    if (ctx.revokedCode) return fail(ctx.revokedCode);
    if (ctx.autoRevoked) return fail('auto-not-allowed');
    return null;
  };
  const validateSite = (
    currentSite: ApiSite | undefined,
  ): BridgeResolution | null => {
    const ctxFailure = checkContext();
    if (ctxFailure) return ctxFailure;
    if (!currentSite?.bridgeSourceId) return fail('not-approved');
    if (auto && !currentSite.bridgeAuto) return fail('auto-not-allowed');
    if (!referenceMatchesSite(ref, currentSite)) return fail('reference-stale');
    return null;
  };
  try {
    // Current approval, identity and the user's own source permissions.
    const site = await findApiSite(ref.source, username);
    const initialFailure = validateSite(site);
    if (initialFailure || !site) return initialFailure ?? fail('not-approved');
    const ids = {
      videoId: ref.videoId,
      lineId: ref.lineId,
      episodeId: ref.episodeId,
    };
    const key = JSON.stringify([
      username,
      site.key,
      site.bridgeRevision,
      site.bridgeIdentity,
      ref.videoId,
      ref.lineId,
      ref.episodeId,
    ]);
    if (ref.expired) {
      const exists = await verifyBridgeEpisode(site, ids, signal);
      const afterDetailCtx = checkContext();
      if (afterDetailCtx) return afterDetailCtx;
      // Re-verify per-user access and autoRecovery after async detail I/O.
      const freshSite = await findApiSite(ref.source, username);
      const afterDetailFailure = validateSite(freshSite);
      if (afterDetailFailure) return afterDetailFailure;
      if (!exists) return fail('reference-missing');
    }
    const now = Date.now();
    const hit = cache.entries.get(key);
    const normalizedFailedVersion = failedVersion?.trim() || undefined;
    let media: Media;
    let awaitedUpstream = false;
    if (!refresh) {
      if (hit && hit.expires > now) {
        media = hit.media;
      } else {
        if (hit && hit.expires <= now) {
          cache.entries.delete(key);
          releaseGenerationIfUnused(key);
        }
        let pending = cache.pending.get(key);
        if (!pending) {
          const gen = ++cache.seq;
          cache.generation.set(key, gen);
          const record: InFlightRecord = {
            key,
            gen,
            revokedCode: undefined,
            promise: Promise.resolve() as unknown as Promise<Media>,
          };
          cache.inFlight.add(record);
          const nextPending = requestMedia(site, ids, username)
            .then((entry) => {
              if (record.revokedCode) {
                throw new BridgeError(record.revokedCode, 'play');
              }
              // Never let a late older resolve overwrite a newer minted version.
              if (cache.generation.get(key) === gen) {
                prune(Date.now());
                cache.entries.set(key, entry);
              }
              return entry.media;
            })
            .finally(() => {
              cache.inFlight.delete(record);
              if (cache.pending.get(key) === nextPending)
                cache.pending.delete(key);
              releaseGenerationIfUnused(key);
            });
          record.promise = nextPending;
          cache.pending.set(key, nextPending);
          pending = nextPending;
        }
        // The shared call keeps its own deadline; a cancelled caller only stops waiting.
        awaitedUpstream = true;
        media = await withSignal(pending, signal);
      }
    } else if (
      hit &&
      hit.expires > now &&
      normalizedFailedVersion &&
      hit.media.version !== normalizedFailedVersion
    ) {
      // Another refresh already superseded the failed version: reuse the newer address.
      media = hit.media;
    } else {
      // Forced refresh for the currently cached (or unknown) failed version:
      // evict the known-bad entry immediately so a refresh failure cannot restore it.
      const evictedVersion =
        normalizedFailedVersion || hit?.media.version || '';
      if (
        hit &&
        (!normalizedFailedVersion ||
          hit.media.version === normalizedFailedVersion)
      ) {
        cache.entries.delete(key);
      }
      const refreshKey = JSON.stringify([key, evictedVersion]);
      let pending = cache.refreshPending.get(refreshKey);
      if (!pending) {
        const gen = ++cache.seq;
        cache.generation.set(key, gen);
        const record: InFlightRecord = {
          key,
          refreshKey,
          gen,
          revokedCode: undefined,
          promise: Promise.resolve() as unknown as Promise<Media>,
        };
        cache.inFlight.add(record);
        const nextPending = requestMedia(site, ids, username)
          .then((entry) => {
            if (record.revokedCode) {
              throw new BridgeError(record.revokedCode, 'play');
            }
            if (cache.generation.get(key) === gen) {
              prune(Date.now());
              cache.entries.set(key, entry);
            }
            return entry.media;
          })
          .finally(() => {
            cache.inFlight.delete(record);
            if (cache.refreshPending.get(refreshKey) === nextPending)
              cache.refreshPending.delete(refreshKey);
            if (cache.pending.get(key) === nextPending)
              cache.pending.delete(key);
            releaseGenerationIfUnused(key);
          });
        record.promise = nextPending;
        cache.refreshPending.set(refreshKey, nextPending);
        cache.pending.set(key, nextPending);
        pending = nextPending;
      }
      awaitedUpstream = true;
      media = await withSignal(pending, signal);
    }
    const finalCtxFailure = checkContext();
    if (finalCtxFailure) return finalCtxFailure;
    if (awaitedUpstream) {
      // Re-validate per-caller permissions after awaiting a shared or fresh
      // upstream play() call (never runs on normal cache hits).
      const finalSite = await findApiSite(ref.source, username);
      const finalFailure = validateSite(finalSite);
      if (finalFailure) return finalFailure;
    }
    return {
      originalUrl: rawUrl,
      resolvedUrl: media.url,
      mediaType: media.mediaType,
      resolved: true,
      referer: media.referer,
      expiresAt: media.expiresAt,
      mediaVersion: media.version,
    };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    const ctxFailure = checkContext();
    if (ctxFailure) return ctxFailure;
    return fail(error instanceof BridgeError ? error.code : 'invalid');
  } finally {
    if (ownsContext) {
      cache.activeResolves.delete(ctx);
    }
  }
}
