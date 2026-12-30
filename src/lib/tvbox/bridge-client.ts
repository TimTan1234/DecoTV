import { randomUUID } from 'node:crypto';

import { createHttpLane, PublicHttpError } from '../public-http-queue';

/**
 * Client for the optional TVBox Bridge (internal versioned HTTP JSON, /v1).
 *
 * The Bridge address is deployer configuration (TVBOX_BRIDGE_URL), not
 * subscription content, so it may point at a private network address. It is a
 * separate trust boundary: requests never follow redirects, carry a service
 * token, have bounded bodies and their own small concurrency lanes so a slow
 * Bridge cannot consume CMS capacity. Playback resolution has its own lane so
 * a burst of searches cannot starve the request a viewer is waiting on.
 */

export type BridgeStage =
  | 'health'
  | 'sources'
  | 'search'
  | 'detail'
  | 'play'
  | 'config';

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    readonly stage: BridgeStage,
    readonly retryable = false,
    readonly status?: number,
    readonly reason?: string,
  ) {
    super(code);
  }
}

const MAX_RESPONSE_BYTES = 1024 * 1024;
const FAILURES_TO_OPEN = 3;
const OPEN_MS = 30_000;
const HEALTH_TTL_MS = 30_000;
/** Out-of-band identity refresh interval; requests carry the identity in-band. */
export const IDENTITY_TTL_MS = 60_000;
/** Maximum age a cached identity may be served stale before conservatively failing closed. */
export const IDENTITY_MAX_STALE_MS = 5 * 60_000;
const IDENTITY_BACKOFF_BASE_MS = 5_000;
const IDENTITY_BACKOFF_MAX_MS = 60_000;
const IDENTITY_TIMEOUT_MS = 3000;
/** The adapter answers with its own timeout before ours fires. */
const ADAPTER_MARGIN_MS = 500;
const MIN_ADAPTER_TIMEOUT_MS = 1000;
export const MIN_LINE_TIMEOUT_MS = MIN_ADAPTER_TIMEOUT_MS + ADAPTER_MARGIN_MS;

export function bridgeSettings() {
  const raw = process.env.TVBOX_BRIDGE_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    return null;
  url.search = '';
  url.hash = '';
  return {
    url: url.href.replace(/\/+$/, ''),
    token: process.env.TVBOX_BRIDGE_TOKEN || '',
    configId: process.env.TVBOX_BRIDGE_CONFIG_ID?.trim() || 'default',
  };
}

export type TvboxTarget = 'primary' | 'supplement';

/** One read-only, operator-pinned series source. Never inherit credentials
 * or a config namespace from the subscription-managed Bridge. */
export function supplementSettings() {
  if (process.env.TVBOX_SEARCH_MODE === 'parallel') return null;
  const main = bridgeSettings();
  const raw = process.env.TVBOX_SUPPLEMENT_URL?.trim();
  const token = process.env.TVBOX_SUPPLEMENT_TOKEN;
  const configId = process.env.TVBOX_SUPPLEMENT_CONFIG_ID?.trim();
  const sourceId = process.env.TVBOX_SUPPLEMENT_SOURCE_ID?.trim();
  const identity = process.env.TVBOX_SUPPLEMENT_IDENTITY?.trim();
  const revision = Number(process.env.TVBOX_SUPPLEMENT_REVISION);
  if (
    !main ||
    !raw ||
    !token ||
    !/^[!-~]{32,256}$/.test(token) ||
    token === main.token ||
    !configId ||
    !/^[\w.-]{1,128}$/.test(configId) ||
    configId === main.configId ||
    configId === 'legado-v1' ||
    !sourceId ||
    !/^\w{1,128}$/.test(sourceId) ||
    !identity ||
    !/^sha256:[a-f0-9]{64}$/.test(identity) ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    return null;
  try {
    const url = new URL(raw);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      url.origin === new URL(main.url).origin
    )
      return null;
    return { url: url.origin, token, configId, sourceId, identity, revision };
  } catch {
    return null;
  }
}

export type BridgeHealth = {
  ready: boolean;
  version?: string;
  capabilities?: string[];
  error?: string;
};

/** What an approval binds to: the adapter's revision label and its verifiable digest. */
export type BridgeIdentity = {
  revision: number;
  identity: string;
  supplement?: RegistrySource;
};

type Counters = {
  overload: number;
  cancelled: number;
  upstream: number;
  transport: number;
};
type State = {
  lanes: Record<
    'search' | 'detail' | 'play',
    ReturnType<typeof createHttpLane>
  >;
  failures: number;
  openUntil: number;
  health?: { at: number; value: BridgeHealth };
  identity?: { at: number; value: BridgeIdentity; url: string };
  identityPending?: Promise<BridgeIdentity | null>;
  identityBackoff: { failures: number; nextRetryAt: number };
  counters: Counters;
};
const globalBridge = globalThis as typeof globalThis & {
  decotvTvboxBridgeV2?: State;
  decotvSupplementBridge?: State;
};
function createState(supplement = false): State {
  return {
    // Keep detail fan-out from displacing pending searches. A 17-site burst
    // can issue two query spellings or up to 51 details for a single spelling.
    lanes: supplement
      ? {
          search: createHttpLane(2, 6),
          detail: createHttpLane(2, 8),
          play: createHttpLane(2, 6),
        }
      : {
          search: createHttpLane(4, 32),
          detail: createHttpLane(3, 54),
          play: createHttpLane(2, 8),
        },
    failures: 0,
    openUntil: 0,
    identityBackoff: { failures: 0, nextRetryAt: 0 },
    counters: { overload: 0, cancelled: 0, upstream: 0, transport: 0 },
  };
}
const primary = (globalBridge.decotvTvboxBridgeV2 ??= createState());
const supplement = (globalBridge.decotvSupplementBridge ??= createState(true));
const selectState = (target: TvboxTarget) =>
  target === 'supplement' ? supplement : primary;
const settingsFor = (
  target: TvboxTarget,
): ReturnType<typeof supplementSettings> | ReturnType<typeof bridgeSettings> =>
  target === 'supplement' ? supplementSettings() : bridgeSettings();

/** Local overload, caller cancellation, upstream site faults and Bridge transport faults, counted apart. */
export function bridgeCounters(target: TvboxTarget = 'primary'): Counters {
  return { ...selectState(target).counters };
}

/**
 * Circuit breaker for the Bridge process itself: only transport failures,
 * Bridge-level 503/429 and our own deadline open it. A single plugin site
 * failing (502/504 from the adapter) is tracked per site instead.
 */
export function bridgeCircuitOpen(
  now = Date.now(),
  target: TvboxTarget = 'primary',
) {
  return now < selectState(target).openUntil;
}

function noteTransportFailure(state: State) {
  state.counters.transport += 1;
  state.failures += 1;
  if (state.failures >= FAILURES_TO_OPEN) {
    state.openUntil = Date.now() + OPEN_MS;
    state.failures = 0;
  }
}

function noteSuccess(state: State) {
  state.failures = 0;
  state.openUntil = 0;
}

async function readJson(response: Response, stage: BridgeStage) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new BridgeError('limit', stage);
    }
    chunks.push(value);
  }
  if (!length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new BridgeError('protocol', stage);
  }
}

const IDENTITY_CODES = new Set([
  'identity-mismatch',
  'revision-mismatch',
  'plugin-digest-mismatch',
  'runtime-plugin-digest-mismatch',
]);

async function call(
  stage: BridgeStage,
  path: string,
  body: Record<string, unknown> | undefined,
  { signal, timeoutMs, onQueue }: Options,
  target: TvboxTarget = 'primary',
): Promise<unknown> {
  const settings = settingsFor(target);
  if (!settings) throw new BridgeError('not-configured', stage);
  const state = selectState(target);
  if (
    'sourceId' in settings &&
    body &&
    (body.sourceId !== settings.sourceId ||
      body.revision !== settings.revision ||
      body.identity !== settings.identity)
  )
    throw new BridgeError('not-approved', stage, false, 403);
  if (
    stage !== 'health' &&
    stage !== 'sources' &&
    bridgeCircuitOpen(Date.now(), target)
  )
    throw new BridgeError('unavailable', stage, true, 503);
  const deadline = AbortSignal.timeout(timeoutMs);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let release: () => void;
  onQueue?.(true);
  try {
    release =
      await state.lanes[
        stage === 'search' || stage === 'detail' ? stage : 'play'
      ](abort);
  } catch (error) {
    if (signal?.aborted) {
      state.counters.cancelled += 1;
      throw signal.reason;
    }
    // Queue wait ran out or the lane is full: a local overload, not a Bridge fault.
    state.counters.overload += 1;
    throw error instanceof PublicHttpError
      ? error
      : new PublicHttpError('overloaded');
  } finally {
    onQueue?.(false);
  }
  const requestId = randomUUID();
  try {
    const response = await fetch(`${settings.url}/v1${path}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: abort,
      headers: {
        accept: 'application/json',
        'x-request-id': requestId,
        ...(settings.token && { authorization: `Bearer ${settings.token}` }),
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body
        ? JSON.stringify({
            ...body,
            requestId,
            timeoutMs: Math.max(
              MIN_ADAPTER_TIMEOUT_MS,
              timeoutMs - ADAPTER_MARGIN_MS,
            ),
            configId: settings.configId,
          })
        : undefined,
    });
    const data = await readJson(response, stage);
    if (!response.ok) {
      const error =
        data && typeof data === 'object'
          ? (data as Record<string, unknown>)
          : {};
      const code =
        typeof error.code === 'string'
          ? error.code.slice(0, 64)
          : `http-${response.status}`;
      if (response.status === 503 || response.status === 429)
        noteTransportFailure(state);
      else if (response.status >= 500) state.counters.upstream += 1;
      // The adapter enforces identity on every call; drop our cached view so
      // the next lookup re-reads it instead of retrying a stale approval.
      if (IDENTITY_CODES.has(code)) {
        state.identity = undefined;
        state.identityBackoff = { failures: 0, nextRetryAt: 0 };
      }
      throw new BridgeError(
        code,
        stage,
        error.retryable === true,
        response.status,
        stage === 'play' &&
          code === 'unsupported-media' &&
          typeof error.reason === 'string' &&
          /^[a-z-]{1,40}$/.test(error.reason)
          ? error.reason
          : undefined,
      );
    }
    noteSuccess(state);
    return data;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    // Caller cancellation (late result, recovery deadline) is not a Bridge fault.
    if (signal?.aborted) {
      state.counters.cancelled += 1;
      throw signal.reason;
    }
    noteTransportFailure(state);
    throw new BridgeError(
      deadline.aborted ? 'timeout' : 'network',
      stage,
      true,
    );
  } finally {
    release();
  }
}

export async function bridgeHealth(
  signal?: AbortSignal,
): Promise<BridgeHealth> {
  const state = primary;
  const cached = state.health;
  if (cached && Date.now() - cached.at < HEALTH_TTL_MS) return cached.value;
  let value: BridgeHealth;
  try {
    const data = (await call('health', '/health', undefined, {
      signal,
      timeoutMs: 3000,
    })) as Record<string, unknown> | null;
    value = {
      ready: data?.ready === true,
      version:
        typeof data?.version === 'string'
          ? data.version.slice(0, 64)
          : undefined,
      capabilities: Array.isArray(data?.capabilities)
        ? data.capabilities
            .filter((item): item is string => typeof item === 'string')
            .slice(0, 32)
        : undefined,
    };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    value = {
      ready: false,
      error: error instanceof BridgeError ? error.code : 'network',
    };
  }
  state.health = { at: Date.now(), value };
  return value;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export type RegistrySource = {
  id: string;
  name: string;
  /** Why the Bridge refuses to execute this site; absent means eligible. */
  reason?: string;
  reasonCode?: string;
  /** Managed mode: the subscription key the site was generated from. */
  upstreamKey?: string;
  adult: unknown;
};

/** What the adapter reports about subscription-managed configuration. */
export type RegistryManaged = {
  enabled: boolean;
  active: boolean;
  fingerprint?: string;
  appliedAt?: string;
  lastApply?: {
    fingerprint?: string;
    at: string;
    ok: boolean;
    code: string;
    rolledBack?: boolean;
  };
};

/**
 * The Bridge registry for the deployer-pinned config. `identity` is a digest
 * the adapter derives from its plugin, configuration and site list; it must
 * be present, because approvals bind to it.
 */
export async function fetchBridgeRegistry(
  signal?: AbortSignal,
  target: TvboxTarget = 'primary',
) {
  const settings = settingsFor(target);
  const state = selectState(target);
  const data = record(
    await call(
      'sources',
      `/sources?${new URLSearchParams({ configId: settings?.configId || '' })}`,
      undefined,
      { signal, timeoutMs: 8000 },
      target,
    ),
  );
  if (
    data?.pluginVerified === false ||
    (record(data?.managed)?.active && data?.pluginVerified !== true)
  ) {
    throw new BridgeError('plugin-digest-mismatch', 'sources', false, 409);
  }
  const revision = Number(data?.revision);
  const identity = typeof data?.identity === 'string' ? data.identity : '';
  if (
    !data ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !/^[\w:.-]{16,128}$/.test(identity) ||
    data.configId !== settings?.configId
  )
    throw new BridgeError('protocol', 'sources');
  const seen = new Set<string>();
  const sources: RegistrySource[] = [];
  for (const item of (Array.isArray(data.sources) ? data.sources : []).slice(
    0,
    500,
  )) {
    const entry = record(item);
    const id = typeof entry?.sourceId === 'string' ? entry.sourceId.trim() : '';
    if (!entry || !id || id.length > 256 || seen.has(id)) {
      if (record(data.managed)?.active)
        throw new BridgeError('protocol', 'sources');
      continue;
    }
    seen.add(id);
    const name =
      typeof entry.name === 'string' && entry.name.trim()
        ? entry.name
            .replace(/\p{Cc}/gu, '')
            .trim()
            .slice(0, 80)
        : id.slice(0, 80);
    const capabilities = record(entry.capabilities);
    const capable =
      capabilities?.search === true &&
      capabilities?.detail === true &&
      capabilities?.play === true;
    sources.push({
      id,
      name,
      ...(typeof entry.reasonCode === 'string' && {
        reasonCode: entry.reasonCode.slice(0, 64),
      }),
      ...(typeof entry.upstreamKey === 'string' && {
        upstreamKey: entry.upstreamKey.slice(0, 160),
      }),
      reason:
        typeof entry.unavailableReason === 'string' && entry.unavailableReason
          ? entry.unavailableReason.slice(0, 200)
          : capable
            ? undefined
            : '缺少搜索、详情或播放能力',
      adult: entry.adult,
    });
  }
  const value: BridgeIdentity = { revision, identity };
  // The secondary service is never a second managed subscription. Require an
  // exact one-site contract and the identity approved at deployment.
  if (settings && 'sourceId' in settings) {
    if (
      data.pluginVerified !== true ||
      record(data.managed)?.enabled !== false ||
      record(data.managed)?.active !== false ||
      identity !== settings.identity ||
      revision !== settings.revision ||
      !Array.isArray(data.sources) ||
      data.sources.length !== 1 ||
      sources.length !== 1 ||
      sources[0].id !== settings.sourceId ||
      sources[0].reason ||
      sources[0].reasonCode
    ) {
      state.identity = undefined;
      throw new BridgeError('identity-mismatch', 'sources', false, 409);
    }
    value.supplement = sources[0];
  }
  if (settings) {
    state.identity = { at: Date.now(), value, url: settings.url };
    state.identityBackoff = { failures: 0, nextRetryAt: 0 };
  }
  const plugin = record(data.plugin);
  const managed = record(data.managed);
  const lastApply = record(managed?.lastApply);
  return {
    ...value,
    configId: settings?.configId || '',
    sources,
    plugin:
      typeof plugin?.sha256 === 'string' && /^[a-f\d]{64}$/.test(plugin.sha256)
        ? { sha256: plugin.sha256 }
        : undefined,
    managed: managed
      ? ({
          enabled: managed.enabled === true,
          active: managed.active === true,
          fingerprint:
            typeof managed.fingerprint === 'string'
              ? managed.fingerprint
              : undefined,
          appliedAt:
            typeof managed.appliedAt === 'string'
              ? managed.appliedAt
              : undefined,
          lastApply: lastApply
            ? {
                at: String(lastApply.at || ''),
                ok: lastApply.ok === true,
                code: String(lastApply.code || '').slice(0, 64),
                fingerprint:
                  typeof lastApply.fingerprint === 'string'
                    ? lastApply.fingerprint
                    : undefined,
                rolledBack:
                  typeof lastApply.rolledBack === 'boolean'
                    ? lastApply.rolledBack
                    : undefined,
              }
            : undefined,
        } satisfies RegistryManaged)
      : undefined,
  };
}

/**
 * Configuration management calls. They bypass the search/play lanes and the
 * circuit breaker: an apply restarts the plugin runtime and may take minutes,
 * which must never hold a slot a viewer is waiting on.
 */
async function configCall(
  path: '/config' | '/config/plan',
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
) {
  const settings = bridgeSettings();
  if (!settings) throw new BridgeError('not-configured', 'config');
  const deadline = AbortSignal.timeout(timeoutMs);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response: Response;
  try {
    response = await fetch(`${settings.url}/v1${path}`, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: abort,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(settings.token && { authorization: `Bearer ${settings.token}` }),
      },
      body: JSON.stringify({ ...body, configId: settings.configId }),
    });
  } catch {
    if (signal?.aborted) throw signal.reason;
    throw new BridgeError(deadline.aborted ? 'timeout' : 'network', 'config');
  }
  const data = record(await readJson(response, 'config'));
  if (!response.ok)
    throw Object.assign(
      new BridgeError(
        typeof data?.code === 'string'
          ? data.code.slice(0, 64)
          : `http-${response.status}`,
        'config',
        false,
        response.status,
      ),
      { detail: data },
    );
  if (!data) throw new BridgeError('protocol', 'config');
  return data;
}

export type BridgePlanSite = {
  upstreamKey: string;
  status: 'ok' | 'skip';
  sourceId?: string;
  code?: string;
  reason?: string;
};

/** Ask the Bridge which subscription plugin sites it can run (no side effects). */
export async function planBridgeConfig(
  sites: Record<string, unknown>[],
  signal?: AbortSignal,
) {
  const data = await configCall('/config/plan', { sites }, signal, 5000);
  const plan: BridgePlanSite[] = [];
  for (const item of Array.isArray(data.sites) ? data.sites : []) {
    const entry = record(item);
    if (!entry || typeof entry.upstreamKey !== 'string') continue;
    plan.push({
      upstreamKey: entry.upstreamKey,
      status: entry.status === 'ok' ? 'ok' : 'skip',
      sourceId: typeof entry.sourceId === 'string' ? entry.sourceId : undefined,
      code: typeof entry.code === 'string' ? entry.code : undefined,
      reason:
        typeof entry.reason === 'string'
          ? entry.reason.slice(0, 200)
          : undefined,
    });
  }
  const plugin = record(data.plugin);
  return {
    sites: plan,
    revision: Number(data.revision),
    pluginSha256:
      typeof plugin?.sha256 === 'string' ? plugin.sha256 : undefined,
  };
}

/** Apply a confirmed site list; resolves once the Bridge runs it or rolled back. */
export async function applyBridgeConfig(body: {
  baseRevision: number;
  fingerprint: string;
  sites: Record<string, unknown>[];
}) {
  const data = await configCall('/config', body, undefined, 12 * 60_000);
  resetBridgeIdentity();
  return {
    revision: Number(data.revision),
    identity: typeof data.identity === 'string' ? data.identity : undefined,
  };
}

/**
 * Current Bridge identity with bounded stale-while-revalidate and failure
 * backoff: at most one registry read per IDENTITY_TTL_MS, failing closed once
 * cached identity exceeds IDENTITY_MAX_STALE_MS, and backing off exponentially
 * when the Bridge is unreachable so offline Bridges never cause request storms.
 */
export async function currentBridgeIdentity(
  target: TvboxTarget = 'primary',
): Promise<BridgeIdentity | null> {
  const state = selectState(target);
  const settings = settingsFor(target);
  if (!settings) return null;
  const now = Date.now();
  const cached =
    state.identity?.url === settings.url ? state.identity : undefined;
  const refresh = () =>
    (state.identityPending ??= fetchBridgeRegistry(
      AbortSignal.timeout(target === 'supplement' ? 1500 : IDENTITY_TIMEOUT_MS),
      target,
    )
      .then((registry) => ({
        revision: registry.revision,
        identity: registry.identity,
        ...(registry.supplement && { supplement: registry.supplement }),
      }))
      .catch(() => {
        const failures = state.identityBackoff.failures + 1;
        const delay = Math.min(
          IDENTITY_BACKOFF_MAX_MS,
          IDENTITY_BACKOFF_BASE_MS * 2 ** (failures - 1),
        );
        state.identityBackoff = {
          failures,
          nextRetryAt: Date.now() + delay,
        };
        return null;
      })
      .finally(() => {
        state.identityPending = undefined;
      }));
  if (cached) {
    const age = now - cached.at;
    const matches =
      !('sourceId' in settings) ||
      (cached.value.identity === settings.identity &&
        cached.value.revision === settings.revision &&
        cached.value.supplement?.id === settings.sourceId);
    if (matches && age < IDENTITY_TTL_MS) return cached.value;
    if (target === 'primary' && age < IDENTITY_MAX_STALE_MS) {
      if (now >= state.identityBackoff.nextRetryAt) void refresh();
      return cached.value;
    }
    // Cached identity exceeded max staleness: fail closed and require fresh read.
    state.identity = undefined;
  }
  if (state.identityPending) return state.identityPending;
  if (now < state.identityBackoff.nextRetryAt) return null;
  return refresh();
}

/** Forget cached identity, health and backoff, e.g. after an owner changes approvals. */
export function resetBridgeIdentity(target: TvboxTarget = 'primary') {
  const state = selectState(target);
  state.identity = undefined;
  state.health = undefined;
  state.identityBackoff = { failures: 0, nextRetryAt: 0 };
}

type Scoped = {
  provider?: 'legado' | 'supplement';
  sourceId: string;
  revision: number;
  identity: string;
};
type Options = {
  signal?: AbortSignal;
  timeoutMs: number;
  onQueue?: (waiting: boolean) => void;
};

export function legadoSettings() {
  const raw = process.env.LEGADO_BRIDGE_URL?.trim();
  const token = process.env.LEGADO_BRIDGE_TOKEN;
  if (!raw || !token || !/^[!-~]{32,256}$/.test(token)) return null;
  try {
    const url = new URL(raw);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      return null;
    return { url: url.origin, token };
  } catch {
    return null;
  }
}

// Keep this optional service outside the TVBox transport circuit and queues.
const legadoLane = createHttpLane(3, 12);
const legadoPlay = createHttpLane(1, 4);
export async function callLegado(
  stage: 'config' | 'search' | 'detail' | 'play',
  body: Record<string, unknown>,
  options: Options,
) {
  const settings = legadoSettings();
  if (!settings) throw new BridgeError('not-configured', stage);
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
  const release = await (stage === 'play' ? legadoPlay : legadoLane)(signal);
  try {
    const response = await fetch(
      settings.url + '/v1/' + (stage === 'config' ? 'import' : stage),
      {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal,
        headers: {
          authorization: 'Bearer ' + settings.token,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );
    const data = await readJson(response, stage);
    if (!response.ok) {
      const code = (data as { code?: unknown } | null)?.code;
      throw new BridgeError(
        typeof code === 'string' ? code : 'upstream',
        stage,
        false,
        response.status,
      );
    }
    return data;
  } catch (error) {
    if (error instanceof BridgeError || options.signal?.aborted) throw error;
    throw new BridgeError(
      deadline.aborted ? 'timeout' : 'network',
      stage,
      true,
    );
  } finally {
    release();
  }
}

export const bridgeApi = {
  sources: (signal?: AbortSignal) => fetchBridgeRegistry(signal),
  search: (body: Scoped & { query: string; page: number }, options: Options) =>
    body.provider === 'legado'
      ? callLegado('search', body, options)
      : call('search', '/search', body, options, body.provider),
  detail: (body: Scoped & { videoId: string }, options: Options) =>
    body.provider === 'legado'
      ? callLegado('detail', body, options)
      : call('detail', '/detail', body, options, body.provider),
  play: (
    body: Scoped & {
      videoId: string;
      lineId: string;
      episodeId: string;
      scope: string;
    },
    options: Options,
  ) =>
    body.provider === 'legado'
      ? callLegado('play', body, options)
      : call('play', '/play', body, options, body.provider),
};
