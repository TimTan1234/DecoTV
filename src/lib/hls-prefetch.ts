import { createHash, randomUUID } from 'node:crypto';

import { verifyM3U8ProxySignature } from './m3u8-proxy';
import {
  fetchWithValidatedRedirects,
  normalizeHeaderUrl,
} from './proxy-security';
import { prefetchEnabled } from './public-http-queue';

const MB = 1024 * 1024;
const MAX_SEGMENT = 4 * MB;
const IDLE = 20_000;
const MAX_LISTS = 64;
const MAX_LIST_BYTES = 16 * MB;
function setting(name: string, fallback: number, max: number) {
  const value = Number(process.env['M3U8_PREFETCH_' + name]);
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, max)
    : fallback;
}

type Cached = { bytes: ArrayBuffer; type: string | null; expires: number };
type Job = {
  controller: AbortController;
  promise: Promise<Cached | undefined>;
  host: string;
};
type Session = {
  owner: string;
  ownerToken: string;
  urls: string[];
  referer?: string;
  size: number;
  last: number;
  index: number;
  ua: string;
  jobs: Map<number, Job>;
  cache: Map<number, Cached>;
  attempted: Set<number>;
  stopped: boolean;
  hits: number;
  joined: number;
  failed: number;
};
type State = {
  sessions: Map<string, Session>;
  cooldown: Map<string, number>;
  active: number;
  hosts: Map<string, number>;
  bytes: number;
  metadata: number;
  timer?: ReturnType<typeof setInterval>;
};
const shared = globalThis as typeof globalThis & { decoHlsPrefetch?: State };
const state: State = (shared.decoHlsPrefetch ??= {
  sessions: new Map(),
  cooldown: new Map(),
  active: 0,
  hosts: new Map(),
  bytes: 0,
  metadata: 0,
});

export function playbackToken(request: Request) {
  const token = new URL(request.url).searchParams.get('pf');
  return token && /^[a-f0-9]{32}$/.test(token) && prefetchEnabled()
    ? token
    : undefined;
}

function owner(request: Request, token: string) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        token,
        request.headers.get('cookie'),
        request.headers.get('authorization'),
        request.headers.get('user-agent'),
      ]),
    )
    .digest('hex');
}

function discard(session: Session, index: number) {
  const cached = session.cache.get(index);
  if (cached) state.bytes -= cached.bytes.byteLength;
  session.cache.delete(index);
}

function stop(session: Session, keep?: number) {
  for (const [i, job] of session.jobs) {
    if (i === keep) continue;
    job.controller.abort();
    session.jobs.delete(i);
  }
  session.attempted.clear();
  for (const i of session.cache.keys()) if (i !== keep) discard(session, i);
}

function remove(id: string, session: Session) {
  session.stopped = true;
  stop(session);
  state.sessions.delete(id);
  state.metadata -= session.size;
}

export function closePlayback(request: Request) {
  const token = playbackToken(request);
  if (!token) return;
  const key = owner(request, token);
  for (const [id, s] of state.sessions) if (s.owner === key) remove(id, s);
}

function sweep() {
  const now = Date.now();
  for (const [host, until] of state.cooldown)
    if (until <= now) state.cooldown.delete(host);
  for (const [id, s] of state.sessions) {
    if (now - s.last > 300_000) remove(id, s);
    else if (now - s.last > IDLE) stop(s);
    else
      for (const [i, entry] of s.cache) if (entry.expires <= now) discard(s, i);
  }
  if (!state.sessions.size && !state.cooldown.size) {
    clearInterval(state.timer);
    state.timer = undefined;
  }
}

// Only register the final, ad-filtered VOD list. Never accept a next URL
// from the asset request. The random handle is not an authorization grant.
export function registerVod(request: Request, body: string) {
  const token = playbackToken(request);
  if (
    !token ||
    !/^#EXT-X-ENDLIST\s*$/m.test(body) ||
    /^#EXT-X-(?:BYTERANGE|PART|PRELOAD-HINT|MAP|I-FRAMES-ONLY|GAP|SKIP|SERVER-CONTROL|PLAYLIST-TYPE:EVENT)/m.test(
      body,
    ) ||
    body.length > 2 * MB
  )
    return body;
  const lines = body.split('\n');
  const urls: string[] = [];
  const id = randomUUID();
  let referer: string | undefined;
  let size = 0;
  try {
    for (const [i, line] of lines.entries()) {
      if (!line.trim() || line.startsWith('#')) continue;
      const asset = new URL(line);
      const p = asset.searchParams;
      const url = p.get('url');
      const ref = p.get('referer') || undefined;
      if (
        asset.pathname !== '/api/proxy/m3u8-asset' ||
        p.get('kind') !== 'segment' ||
        !url ||
        url.length > 8192 ||
        !normalizeHeaderUrl(url) ||
        !verifyM3U8ProxySignature(url, ref, p.get('sig')) ||
        (urls.length && ref !== referer) ||
        urls.length >= 12000
      )
        return body;
      referer = ref;
      lines[i] = line + '&pfid=' + id + '&pi=' + urls.length;
      urls.push(url);
      size += 128 + url.length * 2;
    }
  } catch {
    return body;
  }
  if (urls.length < 2 || new Set(urls).size !== urls.length) return body;
  size += (referer?.length ?? 0) * 2;
  while (
    state.sessions.size >= MAX_LISTS ||
    state.metadata + size > MAX_LIST_BYTES
  ) {
    const oldest = state.sessions.entries().next().value;
    if (!oldest) return body;
    remove(...oldest);
  }
  state.metadata += size;
  state.sessions.set(id, {
    owner: owner(request, token),
    ownerToken: token,
    urls,
    referer,
    size,
    last: Date.now(),
    index: -1,
    ua: '',
    jobs: new Map(),
    cache: new Map(),
    attempted: new Set(),
    stopped: false,
    hits: 0,
    joined: 0,
    failed: 0,
  });
  if (!state.timer) {
    state.timer = setInterval(sweep, 5000);
    state.timer.unref?.();
  }
  return lines.join('\n');
}

function coolDown(host: string) {
  if (state.cooldown.size >= 512) {
    const oldest = state.cooldown.keys().next().value;
    if (oldest) state.cooldown.delete(oldest);
  }
  state.cooldown.set(host, Date.now() + 60_000);
  for (const s of state.sessions.values()) {
    for (const job of s.jobs.values())
      if (job.host === host) job.controller.abort();
  }
}

async function download(
  s: Session,
  i: number,
  host: string,
  signal: AbortSignal,
) {
  const url = s.urls[i];
  const referer = normalizeHeaderUrl(s.referer) || new URL(url).origin + '/';
  // One speculative attempt only. Foreground retries retain their normal
  // headers, range handling, PNG normalization and error classification.
  const response = await fetchWithValidatedRedirects(
    url,
    {
      method: 'GET',
      signal,
      cache: 'no-store',
      headers: {
        Accept: '*/*',
        'User-Agent': s.ua,
        Referer: referer,
        Origin: new URL(referer).origin,
      },
    },
    {
      lane: 'prefetch',
      maxBytes: MAX_SEGMENT,
      maxRedirects: 3,
      timeoutMs: 12000,
    },
  );
  const type = response.headers.get('content-type');
  if (response.status === 403 || response.status === 429) coolDown(host);
  if (
    response.status !== 200 ||
    response.headers.has('content-range') ||
    /^(text\/|application\/(json|.*mpegurl))/i.test(type ?? '') ||
    Number(response.headers.get('content-length')) > MAX_SEGMENT
  ) {
    await response.body?.cancel();
    return;
  }
  const bytes = await response.arrayBuffer();
  const declared = response.headers.get('content-length');
  if (
    !bytes.byteLength ||
    bytes.byteLength > MAX_SEGMENT ||
    signal.aborted ||
    (declared !== null && Number(declared) !== bytes.byteLength)
  )
    return;
  return {
    bytes,
    type,
    expires: Date.now() + setting('TTL_SECONDS', 60, 120) * 1000,
  };
}

function fill(s: Session, foreground: boolean) {
  if (s.stopped || Date.now() - s.last > IDLE) return;
  // A miss already occupies one slot. By default let the player's own
  // forward buffer fill without competing with other viewers on this uplink.
  const slots =
    Math.min(setting('CONCURRENCY', 1, 6), setting('MAX_CONCURRENCY', 6, 6)) -
    Number(foreground);
  const end = Math.min(s.urls.length, s.index + 1 + setting('WINDOW', 8, 12));
  for (let i = s.index + 1; i < end; i++) {
    if (
      s.jobs.size >= slots ||
      state.active >= setting('GLOBAL_CONCURRENCY', 12, 12) ||
      state.bytes + (state.active + 1) * MAX_SEGMENT >
        setting('CACHE_MB', 128, 512) * MB
    )
      break;
    if (s.attempted.has(i) || s.cache.has(i) || s.jobs.has(i)) continue;
    const host = new URL(s.urls[i]).hostname;
    const count = state.hosts.get(host) ?? 0;
    // Leave room for the player. Speculation has its own bounded HTTP lane.
    if (count >= 5 || (state.cooldown.get(host) ?? 0) > Date.now()) continue;
    const controller = new AbortController();
    s.attempted.add(i);
    state.active++;
    state.hosts.set(host, count + 1);
    const promise = download(s, i, host, controller.signal)
      .catch(() => undefined)
      .then((entry) => {
        if (controller.signal.aborted) return;
        if (!entry) {
          s.failed++;
          return;
        }
        s.cache.set(i, entry);
        state.bytes += entry.bytes.byteLength;
        return entry;
      })
      .finally(() => {
        state.active--;
        const remaining = (state.hosts.get(host) ?? 1) - 1;
        if (remaining) state.hosts.set(host, remaining);
        else state.hosts.delete(host);
        if (s.jobs.get(i)?.controller === controller) {
          s.jobs.delete(i);
          fill(s, foreground);
        }
      });
    s.jobs.set(i, { controller, promise, host });
  }
}

export function prefetchSegment(
  request: Request,
  url: string,
  referer: string | undefined,
  ua: string,
) {
  if (!prefetchEnabled() || request.signal.aborted) return;
  const p = new URL(request.url).searchParams;
  const id = p.get('pfid');
  const raw = p.get('pi');
  if (!id || !raw || !/^\d+$/.test(raw)) return;
  const s = state.sessions.get(id);
  const i = Number(raw);
  if (
    !s ||
    s.urls[i] !== url ||
    s.referer !== referer ||
    s.owner !== owner(request, s.ownerToken)
  )
    return;
  s.last = Date.now();
  s.ua = ua;
  state.sessions.delete(id);
  state.sessions.set(id, s);
  if (s.index >= 0 && i !== s.index && i !== s.index + 1) stop(s, i);
  s.index = i;
  for (const k of s.cache.keys()) if (k < i) discard(s, k);
  for (const k of s.attempted) if (k < i) s.attempted.delete(k);
  const cached = s.cache.get(i);
  const hit = cached && cached.expires > Date.now() ? cached : undefined;
  if (cached && !hit) discard(s, i);
  const job = s.jobs.get(i);
  if (hit) s.hits++;
  else if (job) s.joined++;
  fill(s, !hit && !job);
  return {
    status: hit ? 'hit' : job ? 'join' : 'miss',
    stats: () =>
      `hits=${s.hits}; joins=${s.joined}; failures=${s.failed}; active=${s.jobs.size}; cached=${s.cache.size}`,
    onStatus: (status: number) => {
      if (status === 403 || status === 429) coolDown(new URL(url).hostname);
    },
    read: async () => {
      const entry = hit ?? (await job?.promise);
      if (!entry) return;
      const headers = new Headers({
        'Content-Length': String(entry.bytes.byteLength),
      });
      if (entry.type) headers.set('Content-Type', entry.type);
      return new Response(entry.bytes, { headers });
    },
  };
}
