import { randomUUID } from 'node:crypto';

import { sha256 } from './parser';
import type { TvboxPreview } from './types';
import type { SourcePoolSubscription } from '../admin.types';

export class TvboxRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const PREVIEW_TTL = 5 * 60_000;
export const MAX_APPROVED = 150;
export const MAX_SUBSCRIPTIONS = 20;

export interface Draft {
  operation: 'refresh' | 'toggle' | 'delete';
  subscriptionId: string;
  name: string;
  url: string;
  enabled: boolean;
  removeMissing: boolean;
}
export type LocalState = {
  revision: number;
  subscriptions: SourcePoolSubscription[];
};
export type LocalEnvelope = { state: LocalState; signature: string };

interface Snapshot {
  actor: string;
  revision: number;
  subscriptionRevision: number;
  localSignature?: string;
  draft: Draft;
  preview: TvboxPreview;
  eligible: Map<string, { key: string; api: string; name: string }>;
  /** Server-only plugin site definitions the Bridge reported as runnable. */
  plugins?: Map<string, Record<string, unknown>>;
  connected?: boolean;
  bridgeVersion?: string;
  pluginSha256?: string;
  busy?: boolean;
  committed?: { fingerprint: string; result: object; local?: LocalEnvelope };
}

export function createSnapshotRegistry(now = Date.now) {
  const entries = new Map<string, Snapshot>();
  let active = 0;
  return {
    put(entry: Omit<Snapshot, 'preview'> & { preview: TvboxPreview }) {
      for (const [id, stored] of entries)
        if ((stored.preview.expiresAt || 0) <= now() && !stored.busy)
          entries.delete(id);
      if (entries.size >= 16) {
        const victim = [...entries].find(([, value]) => !value.busy);
        if (!victim)
          throw new TvboxRequestError('busy', 429, '预览请求繁忙，请稍后重试');
        entries.delete(victim[0]);
      }
      const id = randomUUID();
      const expiresAt = now() + PREVIEW_TTL;
      const preview = { ...entry.preview, id, expiresAt };
      entries.set(id, { ...entry, preview });
      return preview;
    },
    get(id: unknown, actor: string) {
      const entry = typeof id === 'string' ? entries.get(id) : undefined;
      if (
        !entry ||
        entry.actor !== actor ||
        (entry.preview.expiresAt || 0) <= now()
      )
        throw new TvboxRequestError(
          'expired',
          410,
          '预览无效或已过期，请重新预览',
        );
      if (entry.busy)
        throw new TvboxRequestError('busy', 409, '预览正在处理，请稍后重试');
      return entry;
    },
    async network<T>(run: () => Promise<T>) {
      if (active >= 2)
        throw new TvboxRequestError('busy', 429, '预览请求繁忙，请稍后重试');
      active += 1;
      try {
        return await run();
      } finally {
        active -= 1;
      }
    },
  };
}

export function selectionFingerprint(ids: string[]) {
  return sha256(JSON.stringify([...ids].sort()));
}

const globalRegistry = globalThis as typeof globalThis & {
  decotvTvboxSnapshots?: ReturnType<typeof createSnapshotRegistry>;
};
export const tvboxSnapshots = (globalRegistry.decotvTvboxSnapshots ??=
  createSnapshotRegistry());
