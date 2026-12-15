import {
  applyBridgeConfig,
  BridgeError,
  fetchBridgeRegistry,
  type RegistryManaged,
  resetBridgeIdentity,
} from './bridge-client';
import { sha256 } from './parser';
import { forgetBridgeMedia } from './playback-cache';
import { bridgeSiteKey, forgetBridgeSites } from './source-adapters';
import type { TvboxBridgeConfig } from '../admin.types';
import { persistAdminConfigMutation } from '../admin-config-mutation';
import { getConfig } from '../config';
import { isAdultSite } from '../source-pool';

/**
 * Subscription-managed Bridge approvals (P0).
 *
 * The owner confirms plugin sites once. DecoTV submits them to the Bridge,
 * which generates and runs the configuration. The stored approval is bound
 * to the new Bridge identity only when the Bridge reports exactly the
 * submitted request (fingerprint) on the same reviewed plugin; anything else
 * stays unapproved. Revocations are applied to the managed list itself, so a
 * later bind, refresh or Bridge rollback cannot bring a revoked site back.
 */

type Registry = {
  configId: string;
  revision: number;
  identity: string;
  sources: { id: string; name: string; reason?: string; adult?: unknown }[];
  plugin?: { sha256: string };
  managed?: RegistryManaged;
};

/** The approval to store for `registry`, or undefined when nothing may change. */
export function bindManagedApproval(
  saved: TvboxBridgeConfig | null | undefined,
  registry: Registry,
  now = new Date(),
): TvboxBridgeConfig | undefined {
  const managed = saved?.managed;
  if (
    !saved?.enabled ||
    !managed ||
    managed.state !== 'applying' ||
    registry.configId !== saved.configId ||
    !registry.managed?.enabled ||
    !registry.managed.active ||
    registry.managed.fingerprint !== managed.fingerprint ||
    !registry.plugin ||
    registry.plugin.sha256 !== managed.pluginSha256
  )
    return undefined;
  const wanted = new Map(managed.sites.map((site) => [site.sourceId, site]));
  return {
    ...saved,
    revision: registry.revision,
    identity: registry.identity,
    updatedAt: now.toISOString(),
    sources: registry.sources
      .filter((source) => wanted.has(source.id) && !source.reason)
      .map((source) => {
        const name = wanted.get(source.id)?.name || source.name;
        return {
          id: source.id,
          key: bridgeSiteKey(saved.configId, source.id),
          name,
          is_adult: isAdultSite({
            key: source.id,
            name,
            api: '',
            is_adult: source.adult === true,
          }),
        };
      }),
    managed: {
      ...managed,
      state: 'active',
      error: undefined,
      appliedAt: now.toISOString(),
    },
  };
}

/** Drop caches for sources that are no longer approved under `next`. */
export function bridgeApprovalChanged(next: TvboxBridgeConfig | undefined) {
  const keep = new Set(
    next?.enabled ? next.sources.map((source) => source.key) : [],
  );
  forgetBridgeMedia(
    keep,
    next?.enabled
      ? {
          revision: next.revision,
          identity: next.identity,
          autoRecovery: next.autoRecovery === true,
        }
      : undefined,
  );
  forgetBridgeSites(new Set());
  resetBridgeIdentity();
}

/** Narrow a managed list after an owner revokes sources (by runtime id). */
export function revokeManaged(
  saved: TvboxBridgeConfig,
  revokedSourceIds: Set<string>,
  clear: boolean,
): TvboxBridgeConfig['managed'] {
  const managed = saved.managed;
  if (!managed) return undefined;
  const removed = managed.sites.filter(
    (site) => clear || revokedSourceIds.has(site.sourceId),
  );
  return {
    ...managed,
    sites: managed.sites.filter((site) => !removed.includes(site)),
    revoked: [
      ...new Set([
        ...(managed.revoked || []),
        ...removed.map((site) => site.siteId),
      ]),
    ],
  };
}

export function managedErrorText(
  saved: TvboxBridgeConfig | null,
  remote?: Registry,
) {
  const failure = saved?.lastFailure;
  if (saved?.pending)
    return '接入结果待确认，请稍后重新检查，必要时停用 Bridge';
  if (!saved || !failure) return '';
  const restored =
    saved.enabled &&
    remote &&
    remote.identity === saved.identity &&
    remote.revision === saved.revision &&
    remote.configId === saved.configId &&
    saved.sources.length > 0 &&
    (!saved.managed ||
      (remote.plugin?.sha256 === saved.managed.pluginSha256 &&
        remote.managed?.fingerprint === saved.managed.fingerprint)) &&
    saved.sources.every((s) =>
      remote.sources.some((r) => r.id === s.id && !r.reason),
    );
  const result = !failure.hadPrevious
    ? '首次接入，无旧批准可恢复'
    : failure.rolledBack === false
      ? '上一版本恢复失败'
      : failure.rolledBack === true && restored
        ? '已恢复上一版本'
        : failure.rolledBack === true
          ? '运行时已回退，旧批准未核实'
          : '回滚结果待确认';
  const reason =
    failure.code === 'install-failed'
      ? '配置安装失败，请检查挂载'
      : '插件接入失败';
  return reason + '，' + result + '。请重新检查，必要时停用 Bridge';
}

type ApplyJob = {
  running?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
};
const globalJobs = globalThis as typeof globalThis & {
  decotvBridgeApply?: ApplyJob;
};
const job = (globalJobs.decotvBridgeApply ??= {});

export const managedApplyRunning = () => Boolean(job.running);

async function persistBridge(
  update: (
    saved: TvboxBridgeConfig,
    config: Awaited<ReturnType<typeof getConfig>>,
  ) => TvboxBridgeConfig | undefined,
) {
  // One retry covers a concurrent admin save between read and write.
  for (let attempt = 0; attempt < 2; attempt++) {
    const config = await getConfig();
    const saved = config.TvboxBridgeConfig;
    const next = saved && update(saved, config);
    if (!next) return;
    config.TvboxBridgeConfig = next;
    try {
      await persistAdminConfigMutation(config, { revalidate: false });
      bridgeApprovalChanged(next);
      return;
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('版本冲突')))
        throw error;
    }
  }
}

type RequestData = {
  baseRevision: number;
  fingerprint: string;
  sites: Record<string, unknown>[];
};

// Only the confirmation is durable. Never replay a plugin launch after an
// ambiguous response. The adapter serializes applies and fences registry reads.
async function reconcile(fingerprint: string, request?: RequestData) {
  let failure: TvboxBridgeConfig['lastFailure'];

  const initial = (await getConfig()).TvboxBridgeConfig;
  if (!initial?.enabled || initial.pending?.fingerprint !== fingerprint) return;
  let expected = initial.pending.expectedRevision;
  let identity = initial.pending.expectedIdentity;
  if (request) {
    try {
      const response = await applyBridgeConfig(request);
      expected = response.revision;
      identity = response.identity || undefined;
    } catch (error) {
      if (
        error instanceof BridgeError &&
        (error.code === 'apply-failed' || (error.status && error.status < 500))
      ) {
        const detail = (
          error as BridgeError & { detail?: Record<string, unknown> }
        ).detail;
        failure = {
          code:
            detail?.reason === 'install-failed' ? 'install-failed' : error.code,
          rolledBack:
            typeof detail?.rolledBack === 'boolean'
              ? detail.rolledBack
              : undefined,
          hadPrevious: !!initial.sources.length,
        };
      }
    }
  }
  for (const delay of [0, 300, 1200, 4000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const registry = await fetchBridgeRegistry(
      AbortSignal.timeout(10000),
    ).catch(() => undefined);
    if (!registry && !failure) {
      if (delay === 0 && request && expected !== undefined) {
        await persistBridge((saved) =>
          saved.pending?.fingerprint === fingerprint
            ? {
                ...saved,
                pending: {
                  ...saved.pending,
                  expectedIdentity: identity,
                  expectedRevision: expected,
                },
              }
            : undefined,
        );
      }
      continue;
    }
    await persistBridge((saved, config) => {
      const pending = saved.pending;
      if (!saved.enabled || pending?.fingerprint !== fingerprint) return;
      const sub = config.SourcePoolConfig?.subscriptions?.find(
        (s) => s.subscriptionId === pending.subscriptionId,
      );
      const base = pending.baseRevision;
      if (!sub?.enabled || sub.revision !== pending.subscriptionRevision)
        return {
          ...saved,
          pending: undefined,
          updatedAt: new Date().toISOString(),
        };
      if (
        !failure &&
        registry &&
        base !== undefined &&
        (registry.revision === base || registry.revision === base + 1) &&
        (expected === undefined || registry.revision === expected) &&
        (!identity || identity === registry.identity) &&
        registry.sources.length === pending.sites.length &&
        pending.sites.every((site) =>
          registry.sources.some(
            (r) =>
              r.id === site.sourceId &&
              (!r.reason ||
                (!saved.sources.some((old) => old.id === r.id) &&
                  ['class-missing', 'unsupported', 'disabled'].includes(
                    r.reasonCode ?? '',
                  ))) &&
              (!site.upstreamHash ||
                (r.upstreamKey && sha256(r.upstreamKey) === site.upstreamHash)),
          ),
        )
      ) {
        const bound = bindManagedApproval(
          {
            ...saved,
            pending: undefined,
            managed: pending,
            lastFailure: undefined,
          },
          registry,
        );
        if (bound?.sources.length) {
          // Keep explicit opt-outs when switching back to an earlier subscription.
          const history = { ...saved.revokedBySubscription };
          if (saved.managed?.revoked?.length)
            history[saved.managed.subscriptionId] = saved.managed.revoked;
          delete history[pending.subscriptionId];
          for (const id of Object.keys(history))
            if (
              !config.SourcePoolConfig?.subscriptions.some(
                (s) => s.subscriptionId === id,
              )
            )
              delete history[id];
          return { ...bound, revokedBySubscription: history };
        }
      }
      const last = registry?.managed?.lastApply;
      return {
        ...saved,
        pending: undefined,
        updatedAt: new Date().toISOString(),
        lastFailure: failure ?? {
          code: 'registry-mismatch',
          hadPrevious: !!saved.sources.length,
          rolledBack:
            last?.fingerprint === fingerprint && !last.ok
              ? last.rolledBack
              : undefined,
        },
      };
    });
    return;
  }
}

export function startManagedApply(
  request?: RequestData,
  retries = 10,
  resumeFingerprint?: string,
) {
  if (job.running || (!request && job.retry)) return false;
  if (job.retry) {
    clearTimeout(job.retry);
    job.retry = undefined;
  }
  job.running = (async () => {
    const pending = (await getConfig()).TvboxBridgeConfig?.pending;
    if (
      !pending ||
      (resumeFingerprint && pending.fingerprint !== resumeFingerprint) ||
      (request && pending.fingerprint !== request.fingerprint)
    )
      return;
    await reconcile(pending.fingerprint, request);
    // Cold starts may outlast the short transport retries. Only poll the
    // same operation, with a bounded number of background checks.
    if (
      retries > 0 &&
      (await getConfig()).TvboxBridgeConfig?.pending?.fingerprint ===
        pending.fingerprint
    ) {
      job.retry = setTimeout(() => {
        job.retry = undefined;
        startManagedApply(undefined, retries - 1, pending.fingerprint);
      }, 30000);
      job.retry.unref?.();
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      job.running = undefined;
    });
  return true;
}

/** Wait for a running apply (tests and graceful shutdown). */
export const managedApplySettled = () => job.running ?? Promise.resolve();
