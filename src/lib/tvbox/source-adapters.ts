import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import {
  bridgeApi,
  bridgeCircuitOpen,
  BridgeError,
  type BridgeIdentity,
  bridgeSettings,
  currentBridgeIdentity,
  legadoSettings,
  supplementSettings,
  type TvboxTarget,
} from './bridge-client';
import { BRIDGE_EPISODE_PATH } from './bridge-policy';
import { type DetailLine, forgetLines, rememberLines } from './episode-lines';
import {
  PLAYBACK_BRIDGE_BUDGET_MS,
  type PlaybackBridgeSearch,
} from './playback-search';
import type { AdminConfig } from '../admin.types';
import { type ApiSite, getConfig, getUserEnabledApiKeys } from '../config';
import { getM3U8ProxySecret } from '../m3u8-proxy';
import { lineEpisodeKey } from '../player/episode-match';
import { normalizePlayTitle } from '../player/normalize-play-title';
import { PublicHttpError } from '../public-http-queue';
import { getCachedSearchPage, setCachedSearchPage } from '../search-cache';
import { isAdultSite } from '../source-pool';
import type { SearchResult } from '../types';

/**
 * Capability routing for TVBox sources that cannot use the native CMS path.
 * Native JSON CMS sources keep using downstream.ts unchanged; Bridge sources
 * are dispatched here from searchFromApi / getDetailFromApi.
 *
 * Episodes never carry plugin parameters as media URLs: each episode is a
 * server-signed app-internal reference (/api/tvbox/episode?...) issued only
 * from a Bridge detail answer, bound to the site, revision and identity that
 * produced it, and turned into a media URL on demand by the playback routes.
 */

export { BRIDGE_EPISODE_PATH };
const SEARCH_TIMEOUT_MS = 6000;
const PLAYBACK_SEARCH_TIMEOUT_MS = 8000;
const PARTIAL_RESULT_TTL_MS = 15_000;
const DETAIL_TIMEOUT_MS = 8000;
/**
 * Whole-site budget for one interactive search: queue wait, search and the
 * detail fan-out together. Measured PoC p50 (search + detail) is ~0.4 s for
 * BttwooGuard and ~1.9 s for NmyswvGuard; slower sites lose their results
 * rather than delaying everyone.
 */
export const BRIDGE_SEARCH_BUDGET_MS = 6000;
const DETAIL_FANOUT = 3;
const MAX_ID_LENGTH = 512;
const MAX_EPISODES = 2000;
/** Episode reference lifetime; after it the server re-verifies membership. */
export const REFERENCE_TTL_MS = 12 * 60 * 60_000;
const SITE_FAILURES_TO_OPEN = 3;
const SITE_OPEN_MS = 60_000;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const text = (value: unknown, max = 200) =>
  typeof value === 'string'
    ? value
        .replace(/\p{Cc}/gu, '')
        .trim()
        .slice(0, max)
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : '';
const identifier = (value: unknown) => {
  const id = text(value, MAX_ID_LENGTH + 1);
  return id && id.length <= MAX_ID_LENGTH ? id : '';
};

export function bridgeSiteKey(configId: string, sourceId: string) {
  return `bridge_${createHash('sha256').update(`${configId}\n${sourceId}`).digest('hex').slice(0, 16)}`;
}

// Bridge video IDs are often paths or URLs; the detail route only accepts [\w-].
export const encodeBridgeVideoId = (id: string) =>
  `b${Buffer.from(id).toString('base64url')}`;
export function decodeBridgeVideoId(id: string) {
  if (!/^b[\w-]+$/.test(id)) return '';
  return identifier(Buffer.from(id.slice(1), 'base64url').toString('utf8'));
}

/** Short form of the identity carried in references (full value stays server-side). */
export const identityTag = (identity = '') =>
  createHash('sha256').update(identity).digest('hex').slice(0, 16);

type ReferenceFields = {
  source: string;
  videoId: string;
  lineId: string;
  episodeId: string;
  revision: number;
  identity: string;
  expires: number;
  multi?: boolean;
};

function referenceSignature(
  fields: Omit<ReferenceFields, 'identity'> & {
    tag: string;
  },
) {
  const secret = getM3U8ProxySecret();
  if (!secret) return '';
  return createHmac('sha256', `${secret}\ntvbox-bridge-episode-v1`)
    .update(
      JSON.stringify([
        fields.source,
        fields.revision,
        fields.tag,
        fields.videoId,
        fields.lineId,
        fields.episodeId,
        fields.expires,
        // Legacy and single-line signatures stay byte-for-byte compatible.
        ...(fields.multi ? ['multi'] : []),
      ]),
    )
    .digest('base64url');
}

/**
 * Signed reference to one episode. It carries no user: search results are a
 * shared cache, so user authorization is re-checked when it is resolved and
 * the (possibly user-bound) media address is cached per user only.
 */
export function bridgeEpisodeReference(
  site: Pick<ApiSite, 'key' | 'bridgeRevision' | 'bridgeIdentity'>,
  videoId: string,
  lineId: string,
  episodeId: string,
  now = Date.now(),
  multi = false,
) {
  const fields = {
    source: site.key,
    videoId,
    lineId,
    episodeId,
    revision: site.bridgeRevision ?? -1,
    tag: identityTag(site.bridgeIdentity),
    expires: Math.floor((now + REFERENCE_TTL_MS) / 1000),
    multi,
  };
  return `${BRIDGE_EPISODE_PATH}?${new URLSearchParams({
    s: fields.source,
    v: videoId,
    l: lineId,
    e: episodeId,
    r: String(fields.revision),
    i: fields.tag,
    x: String(fields.expires),
    ...(multi && { m: '1' }),
    g: referenceSignature(fields),
  })}`;
}

export type ParsedReference =
  | { ok: false; code: 'invalid-reference' }
  | ({ ok: true; expired: boolean; tag: string } & Omit<
      ReferenceFields,
      'identity'
    >);

/**
 * Null when `raw` is not a Bridge episode path at all. Any Bridge path that
 * fails integrity checks is an error, never something to play as media.
 */
export function parseBridgeEpisodeReference(
  raw: string,
  origin?: string,
  now = Date.now(),
): ParsedReference | null {
  let url: URL;
  try {
    url = new URL(raw.trim(), origin || 'http://bridge.invalid');
  } catch {
    return null;
  }
  if (url.pathname !== BRIDGE_EPISODE_PATH) return null;
  const invalid = { ok: false, code: 'invalid-reference' } as const;
  if (
    origin ? url.origin !== new URL(origin).origin : !raw.trim().startsWith('/')
  )
    return invalid;
  const get = (name: string) => url.searchParams.get(name) || '';
  const source = get('s');
  const videoId = identifier(get('v'));
  const lineId = identifier(get('l'));
  const episodeId = identifier(get('e'));
  const revision = Number(get('r'));
  const expires = Number(get('x'));
  const tag = get('i');
  const multi = get('m') === '1';
  const signature = get('g');
  if (
    !/^bridge_[\da-f]{16}$/.test(source) ||
    !videoId ||
    !lineId ||
    !episodeId ||
    !Number.isSafeInteger(revision) ||
    !Number.isSafeInteger(expires) ||
    !/^[\da-f]{16}$/.test(tag)
  )
    return invalid;
  const expected = referenceSignature({
    source,
    videoId,
    lineId,
    episodeId,
    revision,
    tag,
    expires,
    multi,
  });
  if (
    !expected ||
    expected.length !== signature.length ||
    !timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  )
    return invalid;
  return {
    ok: true,
    source,
    videoId,
    lineId,
    episodeId,
    revision,
    tag,
    expires,
    expired: expires * 1000 <= now,
    ...(multi && { multi: true }),
  };
}

/** Whether a reference was issued for the site's current approval. */
export function referenceMatchesSite(
  ref: { revision: number; tag: string },
  site: ApiSite,
) {
  return (
    ref.revision === site.bridgeRevision &&
    ref.tag === identityTag(site.bridgeIdentity)
  );
}

/**
 * Approved Bridge sources as ApiSites. Empty when the Bridge is not deployed,
 * disabled, tripped, or when the saved approval does not match the identity
 * the Bridge currently reports (plugin, config or registry changed, or an
 * approval saved before identities existed).
 */
export function bridgeApiSites(
  config: AdminConfig,
  identity: BridgeIdentity | null,
): ApiSite[] {
  const settings = bridgeSettings();
  const bridge = config.TvboxBridgeConfig;
  if (
    !settings ||
    !bridge?.enabled ||
    bridge.configId !== settings.configId ||
    !bridge.identity ||
    !identity ||
    bridge.identity !== identity.identity ||
    bridge.revision !== identity.revision ||
    bridgeCircuitOpen()
  )
    return [];
  return bridge.sources.map((source) => ({
    key: source.key,
    name: source.name,
    api: `bridge://${encodeURIComponent(bridge.configId)}/${encodeURIComponent(source.id)}`,
    bridgeSourceId: source.id,
    bridgeRevision: bridge.revision,
    bridgeIdentity: bridge.identity,
    bridgeAuto: bridge.autoRecovery === true,
    requestPolicy: 'public' as const,
    is_adult: source.is_adult,
  }));
}

/**
 * Bridge sources visible to a user. Users limited by enabledApis only see
 * Bridge keys explicitly granted to them. Playback searches only include TVBox
 * Bridge sources when the owner allowed automatic recovery; Legado sources are
 * available for manual switching and never auto-selected.
 */
export async function getBridgeSites(
  username: string | undefined,
  options: {
    playback?: boolean;
    provider?: 'tvbox' | 'legado';
    target?: TvboxTarget;
    key?: string;
  } = {},
): Promise<ApiSite[]> {
  const tvbox =
    options.provider === 'legado' ? [] : await getTvboxSites(username, options);
  if (options.provider === 'tvbox' || !legadoSettings()) return tvbox;
  return [...tvbox, ...legadoApiSites(await getConfig(), username)];
}

export function legadoApiSites(
  config: AdminConfig,
  username?: string,
): ApiSite[] {
  if (!config.LegadoSources?.length || !legadoSettings()) return [];
  const allowed = getUserEnabledApiKeys(config, username);
  return config.LegadoSources.map(
    (source): ApiSite => ({
      key: bridgeSiteKey('legado-v1', source.id),
      name: source.name,
      api: 'legado://' + source.id,
      requestPolicy: 'public',
      bridgeSourceId: source.id,
      bridgeRevision: 1,
      bridgeIdentity: source.identity,
      bridgeProvider: 'legado',
      bridgeAuto: false,
      is_adult: source.is_adult,
    }),
  ).filter((site) => !allowed || allowed.has(site.key));
}

/** This approval is deployer-pinned. A registry cannot opt in a second site,
 * replace the managed subscription, or enable automatic playback by itself. */
export function supplementApiSite(
  config: AdminConfig,
  current: BridgeIdentity | null,
): ApiSite | undefined {
  const pin = supplementSettings();
  const main = config.TvboxBridgeConfig;
  const source = current?.supplement;
  if (
    !pin ||
    !main?.enabled ||
    main.configId !== bridgeSettings()?.configId ||
    !source ||
    source.id !== pin.sourceId ||
    source.reason ||
    source.reasonCode ||
    current?.identity !== pin.identity ||
    current.revision !== pin.revision ||
    bridgeCircuitOpen(Date.now(), 'supplement') ||
    isAdultSite({
      key: source.id,
      name: source.name,
      api: '',
      is_adult: source.adult,
    })
  )
    return;
  const key = bridgeSiteKey(pin.configId, source.id);
  if (main.sources.some((site) => site.key === key)) return;
  return {
    key,
    name: source.name,
    api: `bridge://${pin.configId}/${source.id}`,
    bridgeProvider: 'supplement',
    bridgeSourceId: source.id,
    bridgeRevision: pin.revision,
    bridgeIdentity: pin.identity,
    bridgeAuto: main.autoRecovery === true,
    requestPolicy: 'public',
    is_adult: false,
  };
}

async function getTvboxSites(
  username: string | undefined,
  options: { playback?: boolean; target?: TvboxTarget; key?: string },
): Promise<ApiSite[]> {
  const initialConfig = await getConfig();
  const initialBridge = initialConfig.TvboxBridgeConfig;
  if (!initialBridge?.enabled || !bridgeSettings()) return [];
  if (initialBridge.pending)
    void import('./bridge-managed')
      .then((m) => m.startManagedApply())
      .catch(() => undefined);
  if (options.playback && !initialBridge.autoRecovery) return [];
  const pin = supplementSettings();
  const extraKey = pin && bridgeSiteKey(pin.configId, pin.sourceId);
  // Revalidating a signed episode on either backend must never wait for the
  // other backend. Discovery can also run each group under its own deadline.
  const target = options.key
    ? options.key === extraKey
      ? 'supplement'
      : 'primary'
    : options.target;
  const [identity, extra] = await Promise.all([
    target !== 'supplement' ? currentBridgeIdentity() : null,
    target !== 'primary' && pin ? currentBridgeIdentity('supplement') : null,
  ]);
  if (!identity && !extra) return [];
  // Re-read the latest config after awaiting Bridge identity so user/group
  // permission changes or Bridge disablement during the await take effect.
  const config = await getConfig();
  const bridge = config.TvboxBridgeConfig;
  if (!bridge?.enabled) return [];
  if (options.playback && !bridge.autoRecovery) return [];
  const allowed = getUserEnabledApiKeys(config, username);
  const sites = bridgeApiSites(config, identity);
  const supplement = extra && supplementApiSite(config, extra);
  if (supplement) sites.push(supplement);
  return sites.filter((site) => !allowed || allowed.has(site.key));
}

/**
 * `play` means the Bridge returned a media address; `played` means the
 * player reported decoded frames while the video kept advancing.
 */
type StageName = 'search' | 'detail' | 'play' | 'played';
type StageRecord = { ok: boolean; at: string; code?: string };
type SiteHealth = { failures: number; openUntil: number };
type CachedVideoMeta = {
  title: string;
  year?: string;
  poster?: string;
  remarks?: string;
};
const MAX_VIDEO_META_ENTRIES = 4000;
const META_VERIFY_TIMEOUT_MS = 3000;
const globalStages = globalThis as typeof globalThis & {
  decotvStreaks?: Map<
    string,
    { key: string; version: string; seq: number; at: number }
  >;
  decotvBridgeStages?: Map<string, Partial<Record<StageName, StageRecord>>>;
  decotvBridgeSiteHealth?: Map<string, SiteHealth>;
  decotvBridgeVideoMeta?: Map<string, CachedVideoMeta>;
};
export const bridgeStreaks = (globalStages.decotvStreaks ??= new Map());
const stages = (globalStages.decotvBridgeStages ??= new Map());
const siteHealth = (globalStages.decotvBridgeSiteHealth ??= new Map());
const videoMetaCache = (globalStages.decotvBridgeVideoMeta ??= new Map());

function videoMetaKey(
  site: Pick<ApiSite, 'key' | 'bridgeRevision' | 'bridgeIdentity'>,
  videoId: string,
) {
  return JSON.stringify([
    site.key,
    site.bridgeRevision ?? -1,
    site.bridgeIdentity || '',
    videoId,
  ]);
}

function rememberVideoMeta(
  site: Pick<ApiSite, 'key' | 'bridgeRevision' | 'bridgeIdentity'>,
  videoId: string,
  video: Record<string, unknown>,
) {
  const title = text(video.title, 200).replace(/\s+/g, ' ');
  if (!title || !videoId) return;
  const key = videoMetaKey(site, videoId);
  videoMetaCache.delete(key);
  videoMetaCache.set(key, {
    title,
    year: text(video.year, 16) || undefined,
    poster: text(video.poster, 2048) || undefined,
    remarks: text(video.remarks, 120) || undefined,
  });
  if (videoMetaCache.size > MAX_VIDEO_META_ENTRIES) {
    const oldest = videoMetaCache.keys().next().value;
    if (oldest) videoMetaCache.delete(oldest);
  }
}

/** A site whose plugin keeps failing is skipped in searches for a while; the Bridge stays usable. */
export function bridgeSiteOpen(key: string, now = Date.now()) {
  return (siteHealth.get(key)?.openUntil || 0) > now;
}

function noteSiteOutcome(key: string, error?: unknown) {
  if (!error) {
    siteHealth.delete(key);
    return;
  }
  // Only plugin/upstream faults count; local overload, cancellation and
  // Bridge-wide outages are accounted elsewhere.
  if (
    !(error instanceof BridgeError) ||
    error.code === 'unavailable' ||
    !(error.code === 'timeout' || (error.status ?? 0) >= 500)
  )
    return;
  const entry = siteHealth.get(key) || { failures: 0, openUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= SITE_FAILURES_TO_OPEN) {
    entry.openUntil = Date.now() + SITE_OPEN_MS;
    entry.failures = 0;
  }
  siteHealth.set(key, entry);
}

/**
 * Per-source stage health kept in memory. Bridge readiness and individual
 * stages are recorded separately: a ready Bridge does not mean a site plays.
 */
export function noteBridgeStage(
  key: string,
  stage: StageName,
  error?: unknown,
) {
  if (error instanceof BridgeError && error.code === 'unavailable') return;
  if (stage === 'search' || stage === 'detail') noteSiteOutcome(key, error);
  const entry = stages.get(key) || {};
  entry[stage] = {
    ok: !error,
    at: new Date().toISOString(),
    ...(error
      ? { code: error instanceof BridgeError ? error.code : 'invalid' }
      : {}),
  };
  stages.set(key, entry);
}

export function bridgeStageSnapshot() {
  return Object.fromEntries(stages);
}

/** Drop runtime state for sources that are no longer approved. */
export function forgetBridgeSites(keep: Set<string>) {
  bridgeStreaks.clear();
  forgetLines(keep);
  for (const map of [stages, siteHealth])
    for (const key of map.keys()) if (!keep.has(key)) map.delete(key);
  for (const key of videoMetaCache.keys()) {
    try {
      const siteKey = (JSON.parse(key) as string[])[0];
      if (!keep.has(siteKey)) videoMetaCache.delete(key);
    } catch {
      videoMetaCache.delete(key);
    }
  }
}

export function bridgeScope(site: ApiSite) {
  if (!site.bridgeSourceId || site.bridgeRevision === undefined)
    throw new BridgeError('not-approved', 'search');
  return {
    ...(site.bridgeProvider && { provider: site.bridgeProvider }),
    sourceId: site.bridgeSourceId,
    revision: site.bridgeRevision,
    identity: site.bridgeIdentity || '',
  };
}

const annotate = (site: ApiSite, result: SearchResult): SearchResult => ({
  ...result,
  bridge_auto: site.bridgeAuto === true,
  ...(site.bridgeProvider === 'supplement' && { bridge_supplement: true }),
});

function baseResult(
  site: ApiSite,
  video: Record<string, unknown>,
  videoId: string,
): SearchResult {
  const year = text(video.year, 16).match(/\d{4}/)?.[0];
  return {
    id: encodeBridgeVideoId(videoId),
    title: text(video.title, 200).replace(/\s+/g, ' '),
    poster: /^https?:\/\//i.test(text(video.poster, 2048))
      ? text(video.poster, 2048)
      : '',
    episodes: [],
    episodes_titles: [],
    source: site.key,
    source_name: site.name,
    year: year || 'unknown',
    remarks: text(video.remarks, 120),
    quality_tag: text(video.remarks, 120),
    type_name: text(video.typeName, 60) || undefined,
    desc: text(video.description, 2000) || undefined,
  };
}

async function fetchDetail(
  site: ApiSite,
  videoId: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  onQueue?: (waiting: boolean) => void,
) {
  const data = record(
    await bridgeApi.detail(
      { ...bridgeScope(site), videoId },
      { signal, timeoutMs, onQueue },
    ),
  );
  const video = record(data?.video);
  const lines: DetailLine[] = (Array.isArray(data?.lines) ? data.lines : [])
    .slice(0, 50)
    .map((line) => {
      const item = record(line);
      const lineId = identifier(item?.lineId);
      const rows = (Array.isArray(item?.episodes) ? item.episodes : [])
        .slice(0, MAX_EPISODES)
        .map((episode, index) => {
          const row = record(episode);
          const title = text(row?.title, 80);
          return {
            id: identifier(row?.episodeId),
            title: title || `第 ${index + 1} 集`,
            ...((!title || row?.generatedTitle === true) && {
              generatedTitle: true,
            }),
            order: Number(row?.order),
          };
        })
        .filter((row) => row.id);
      if (rows.every((row) => Number.isFinite(row.order)))
        rows.sort((a, b) => a.order - b.order);
      return { lineId, rows };
    })
    .filter((line) => line.lineId && line.rows.length);
  if (video?.videoId && video.videoId !== videoId)
    throw new BridgeError('protocol', 'detail');
  return { video, lines };
}

async function recoverMissingDetailMeta(
  site: ApiSite,
  encodedId: string,
  videoId: string,
  video: Record<string, unknown>,
  options: { username?: string; signal?: AbortSignal; timeoutMs: number },
): Promise<CachedVideoMeta | null> {
  const cached = videoMetaCache.get(videoMetaKey(site, videoId));
  if (cached?.title) return cached;

  const username = options.username?.trim();
  if (!username || username === '__local__') return null;

  const { db } = await import('../db');
  const [playRecord, favorite] = await Promise.all([
    db.getPlayRecord(username, site.key, encodedId).catch(() => null),
    db.getFavorite(username, site.key, encodedId).catch(() => null),
  ]);
  const candidateTitle = text(
    playRecord?.title || favorite?.title,
    200,
  ).replace(/\s+/g, ' ');
  if (!candidateTitle) return null;

  const detailYear = text(video.year, 16).match(/\d{4}/)?.[0];
  const savedYear = text(playRecord?.year || favorite?.year, 16).match(
    /\d{4}/,
  )?.[0];
  if (detailYear && savedYear && detailYear !== savedYear) {
    throw new BridgeError('metadata-mismatch', 'detail');
  }

  // Bounded single-page verification search against the current plugin
  // identity: only accept an exact videoId match, never a similar-title guess.
  const searchData = record(
    await bridgeApi
      .search(
        { ...bridgeScope(site), query: candidateTitle, page: 1 },
        {
          signal: options.signal,
          timeoutMs: Math.min(META_VERIFY_TIMEOUT_MS, options.timeoutMs),
        },
      )
      .catch((error) => {
        if (options.signal?.aborted) throw error;
        return undefined;
      }),
  );
  if (!searchData || !Array.isArray(searchData.items)) return null;
  const matched = searchData.items
    .slice(0, 30)
    .map((item) => record(item))
    .find(
      (item) =>
        item &&
        identifier(item.videoId) === videoId &&
        Boolean(text(item.title, 200)),
    );
  if (!matched) {
    throw new BridgeError('metadata-mismatch', 'detail');
  }
  const matchedYear = text(matched.year, 16).match(/\d{4}/)?.[0];
  if (savedYear && matchedYear && savedYear !== matchedYear) {
    throw new BridgeError('metadata-mismatch', 'detail');
  }
  const recovered: CachedVideoMeta = {
    title: text(matched.title, 200).replace(/\s+/g, ' '),
    year: text(matched.year, 16) || savedYear || undefined,
    poster: text(matched.poster, 2048) || undefined,
    remarks: text(matched.remarks, 120) || undefined,
  };
  rememberVideoMeta(site, videoId, recovered);
  return recovered;
}

/** Supplemental results must have real episode labels. A movie with several
 * editions, or an upstream-generated sequence, is not evidence of a series.
 * Prefer a strict majority when one mirror appends unrelated extra rows. */
function seriesLine(lines: DetailLine[]) {
  const series = lines.filter((line) => {
    const keys = new Set<string>();
    for (const row of line.rows) {
      if (row.generatedTitle) continue;
      const key = lineEpisodeKey(row.title, false);
      if (key.startsWith('episode:')) keys.add(key);
      if (keys.size >= 2) return true;
    }
    return false;
  });
  if (!series.length) throw new BridgeError('not-series', 'detail');
  const counts = new Map<number, number>();
  for (const { rows } of series)
    counts.set(rows.length, (counts.get(rows.length) || 0) + 1);
  return (
    series.find(
      ({ rows }) => (counts.get(rows.length) || 0) > series.length / 2,
    ) ?? series[0]
  );
}

function excludedMovie(error: unknown) {
  return error instanceof BridgeError && error.code === 'not-series';
}

export async function getBridgeDetail(
  site: ApiSite,
  id: string,
  {
    signal,
    timeoutMs = DETAIL_TIMEOUT_MS,
    username,
    onQueue,
  }: {
    signal?: AbortSignal;
    timeoutMs?: number;
    username?: string;
    onQueue?: (waiting: boolean) => void;
  } = {},
): Promise<SearchResult> {
  const videoId = decodeBridgeVideoId(id);
  if (!videoId) throw new Error('Bridge 影片 ID 无效');
  try {
    const { video, lines } = await fetchDetail(
      site,
      videoId,
      signal,
      timeoutMs,
      onQueue,
    );
    if (!video || !lines.length) throw new BridgeError('empty', 'detail');
    let mergedVideo = video;
    if (text(video.title)) {
      rememberVideoMeta(site, videoId, video);
    } else {
      const recovered = await recoverMissingDetailMeta(
        site,
        id,
        videoId,
        video,
        { username, signal, timeoutMs },
      );
      if (!recovered?.title) {
        throw new BridgeError('metadata-unavailable', 'detail');
      }
      mergedVideo = {
        ...video,
        title: recovered.title,
        year: text(video.year, 16) || recovered.year || '',
        poster: text(video.poster, 2048) || recovered.poster || '',
        remarks: text(video.remarks, 120) || recovered.remarks || '',
      };
    }
    // Keep a stable public episode list and the alternatives on the server.
    const line =
      site.bridgeProvider === 'supplement'
        ? seriesLine(lines)
        : lines.reduce((best, item) =>
            item.rows.length > best.rows.length ? item : best,
          );
    const multi = rememberLines(site, videoId, lines);
    const result = baseResult(site, mergedVideo, videoId);
    const now = Date.now();
    result.episodes = line.rows.map((row) =>
      bridgeEpisodeReference(site, videoId, line.lineId, row.id, now, multi),
    );
    result.episodes_titles = line.rows.map((row) => row.title);
    noteBridgeStage(site.key, 'detail');
    return annotate(site, result);
  } catch (error) {
    if (!signal?.aborted && !excludedMovie(error))
      noteBridgeStage(site.key, 'detail', error);
    throw error;
  }
}

/**
 * Re-verifies that an expired (but authentic) reference still names an
 * episode of the video and line in the Bridge's current detail answer.
 */
export async function verifyBridgeEpisode(
  site: ApiSite,
  ids: { videoId: string; lineId: string; episodeId: string },
  signal?: AbortSignal,
) {
  const { lines } = await fetchDetail(
    site,
    ids.videoId,
    signal,
    DETAIL_TIMEOUT_MS,
  );
  const exists = lines.some(
    (line) =>
      line.lineId === ids.lineId &&
      line.rows.some((row) => row.id === ids.episodeId),
  );
  if (exists) rememberLines(site, ids.videoId, lines);
  return exists;
}

const asBridgeError = (error: unknown, stage: 'search' | 'detail') =>
  (error as { name?: string } | null)?.name === 'TimeoutError'
    ? new BridgeError('timeout', stage, true)
    : error;

export async function searchBridge(
  site: ApiSite,
  query: string,
  options: {
    signal?: AbortSignal;
    includeUnplayable?: boolean;
    skipCache?: boolean;
    budgetMs?: number;
    playbackBridge?: PlaybackBridgeSearch;
    onBridgeDetail?: (result: SearchResult) => void | Promise<void>;
    onLocalOverload?: () => void;
  } = {},
): Promise<SearchResult[]> {
  const playback = options.playbackBridge;
  const stats = playback?.stats;
  // Different requested years can select different top-three candidates.
  const cacheKey = JSON.stringify([
    'bridge',
    site.key,
    site.bridgeRevision,
    site.bridgeIdentity,
    playback?.year || '',
  ]);
  const useCache = !options.skipCache && !options.includeUnplayable;
  const cached = useCache ? getCachedSearchPage(cacheKey, query, 1) : null;
  if (cached?.status === 'ok') {
    if (stats) stats.cacheStatus = cached.partial ? 'partial-hit' : 'hit';
    return cached.data.map((item) => annotate(site, item));
  }
  if (bridgeSiteOpen(site.key)) {
    if (stats) stats.partialReason = 'circuit-open';
    return [];
  }
  const duration =
    options.budgetMs ??
    (playback ? PLAYBACK_BRIDGE_BUDGET_MS : BRIDGE_SEARCH_BUDGET_MS);
  const until = Date.now() + duration;
  const budget = AbortSignal.timeout(duration);
  const signal = options.signal
    ? AbortSignal.any([options.signal, budget])
    : budget;
  const left = () => Math.max(1000, until - Date.now());
  const failure = (error: unknown, stage: 'search' | 'detail') => {
    const overloaded =
      error instanceof PublicHttpError && error.code === 'overloaded';
    if (overloaded && stage === 'detail') options.onLocalOverload?.();
    if (!stats) return;
    if (
      signal.aborted ||
      (error instanceof BridgeError && error.code === 'timeout')
    ) {
      stats.partialReason = 'timeout';
    } else if (overloaded) {
      stats.partialReason = 'local-overload';
    } else if (error instanceof BridgeError && error.code === 'overloaded') {
      stats.partialReason = 'adapter-overload';
    } else {
      stats.partialReason =
        stage === 'search' ? 'search-error' : 'detail-error';
    }
  };
  let items: { videoId: string; video: Record<string, unknown> }[];
  stats?.start('search');
  try {
    const data = record(
      await bridgeApi.search(
        { ...bridgeScope(site), query, page: 1 },
        {
          signal,
          timeoutMs: Math.min(
            playback ? PLAYBACK_SEARCH_TIMEOUT_MS : SEARCH_TIMEOUT_MS,
            left(),
          ),
          onQueue: stats?.queue,
        },
      ),
    );
    items = (Array.isArray(data?.items) ? data.items : [])
      .slice(0, 30)
      .map((item) => {
        const video = record(item);
        return { videoId: identifier(video?.videoId), video: video || {} };
      })
      .filter((item) => item.videoId && text(item.video.title));
    if (stats) stats.searchHits = items.length;
    for (const item of items) {
      rememberVideoMeta(site, item.videoId, item.video);
    }
    noteBridgeStage(site.key, 'search');
  } catch (raw) {
    const error = asBridgeError(raw, 'search');
    failure(error, 'search');
    if (options.signal?.aborted) throw raw;
    noteBridgeStage(site.key, 'search', error);
    throw error;
  } finally {
    stats?.end();
  }

  const needle = normalizePlayTitle(query);
  const ranked = items
    .map((item) => {
      const title = normalizePlayTitle(text(item.video.title));
      const year = text(item.video.year, 16).match(/\d{4}/)?.[0];
      const titleScore = title === needle ? 4 : title.includes(needle) ? 2 : 0;
      return {
        ...item,
        score: titleScore + (playback?.year && year === playback.year ? 1 : 0),
      };
    })
    .sort((a, b) => b.score - a.score);
  // Some catalogs append unrelated popular titles even for an exact search.
  // Do not spend the backup's deadline expanding them. Keep same-name entries
  // since a movie or special often precedes the actual series.
  const candidates = (
    site.bridgeProvider === 'supplement'
      ? ranked.filter((item) => needle && item.score >= 2)
      : ranked
  ).slice(0, DETAIL_FANOUT);
  // A filtered film is a complete response, not a partial outage.
  let excluded = 0;
  const detail = async (item: (typeof candidates)[number]) => {
    stats?.start('detail');
    try {
      const result = await getBridgeDetail(
        site,
        encodeBridgeVideoId(item.videoId),
        {
          signal,
          timeoutMs: Math.min(DETAIL_TIMEOUT_MS, left()),
          onQueue: stats?.queue,
        },
      );
      if (stats) stats.detailSucceeded++;
      return result;
    } catch (error) {
      if (excludedMovie(error)) excluded++;
      else failure(error, 'detail');
      return null;
    } finally {
      stats?.end();
    }
  };

  let results: SearchResult[] = [];
  if (playback) {
    // Only one outstanding detail per site. Publish before waiting for peers.
    for (const [index, item] of candidates.entries()) {
      if (signal.aborted) break;
      const result = await detail(item);
      if (result && !signal.aborted) {
        results.push(result);
        await playback.emit(result);
      }
      if (index === 0 && candidates.length > 1 && !signal.aborted)
        await playback.firstDetailDone();
    }
  } else {
    // Preserve early matches even if a different detail exhausts the
    // shared search deadline. The routes deduplicate the final/cached batch.
    results = (
      await Promise.all(
        candidates.map(async (candidate) => {
          const result = await detail(candidate);
          if (result && !signal.aborted) await options.onBridgeDetail?.(result);
          return result;
        }),
      )
    ).filter((item): item is SearchResult => Boolean(item));
  }
  if (options.includeUnplayable && site.bridgeProvider !== 'supplement')
    results.push(
      ...ranked
        .slice(DETAIL_FANOUT)
        .map((item) =>
          annotate(site, baseResult(site, item.video, item.videoId)),
        ),
    );
  if (
    useCache &&
    results.length &&
    (!options.signal?.aborted || options.signal.reason?.name === 'TimeoutError')
  ) {
    const partial = results.length + excluded < candidates.length;
    setCachedSearchPage(
      cacheKey,
      query,
      1,
      'ok',
      results,
      1,
      partial ? PARTIAL_RESULT_TTL_MS : undefined,
    );
  }
  options.signal?.throwIfAborted();
  return results;
}
