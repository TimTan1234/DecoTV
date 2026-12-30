import type { SearchResult } from '../types';

/** Per-title/season/episode playback state.  This module is deliberately pure so
 * the scheduling rules can be tested without mounting the player. */
export type PlaybackLineState =
  | 'discovered'
  | 'pending'
  | 'probing'
  | 'verified'
  | 'sustainable'
  | 'degraded'
  | 'failed'
  | 'cooling';

export type PlaybackSessionIdentity = {
  title: string;
  year?: string;
  season?: string;
  episode: number;
};

export const PLAYBACK_SEARCH_DEFAULTS = {
  firstRoundSites: 10,
  batchSites: 6,
  maxSites: 60,
  reliableBackups: 2,
  preferredStartupMs: 4000,
  startupBudgetMs: 12000,
  failoverConsiderAfterMs: 7000,
  emergencySearchBudgetMs: 18000,
  backgroundProbeConcurrency: 2,
} as const;

export interface VerifiedSwitchTarget {
  sessionKey: string;
  generation: number;
  episodeIndex: number;
  source: string;
  id: string;
  mediaFingerprint?: string;
  position: number;
  verifiedAt: number;
  evidence: 'media' | 'browser' | 'throughput';
  durationSeconds?: number;
}

export interface ProbeQueueTask<T> {
  key: string;
  value: T;
  priority?: number;
}

/**
 * A session-scoped append-only queue. It owns one concurrency budget and one
 * cancellation signal; callers may add work without spawning another queue.
 */
export class PlaybackProbeQueue<T> {
  private readonly pending = new Map<string, ProbeQueueTask<T>>();
  private readonly running = new Set<string>();
  private controller = new AbortController();
  private worker: ((value: T, signal: AbortSignal) => Promise<void>) | null =
    null;
  private pumping = false;
  private readonly idleListeners = new Set<() => void>();
  private generation = 0;

  constructor(private readonly concurrency = 2) {}

  setWorker(worker: (value: T, signal: AbortSignal) => Promise<void>) {
    this.worker = worker;
    void this.pump();
  }

  enqueue(tasks: ProbeQueueTask<T>[], generation = this.generation) {
    if (generation !== this.generation) return;
    for (const task of tasks) {
      if (!this.running.has(task.key) && !this.pending.has(task.key)) {
        this.pending.set(task.key, task);
      }
    }
    void this.pump();
  }

  cancelAll() {
    this.controller.abort();
    this.controller = new AbortController();
    this.pending.clear();
    this.generation += 1;
    this.notifyIdle();
  }

  getGeneration() {
    return this.generation;
  }

  get pendingCount() {
    return this.pending.size;
  }

  get runningCount() {
    return this.running.size;
  }

  get aborted() {
    return this.controller.signal.aborted;
  }

  waitForIdle() {
    if (!this.pending.size && !this.running.size) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleListeners.add(resolve));
  }

  private notifyIdle() {
    if (this.pending.size || this.running.size) return;
    this.idleListeners.forEach((resolve) => resolve());
    this.idleListeners.clear();
  }

  private async pump() {
    if (this.pumping || !this.worker) return;
    this.pumping = true;
    try {
      while (this.running.size < this.concurrency && this.pending.size > 0) {
        const task = [...this.pending.values()].sort(
          (a, b) => (b.priority || 0) - (a.priority || 0),
        )[0];
        if (!task) break;
        this.pending.delete(task.key);
        this.running.add(task.key);
        void this.worker(task.value, this.controller.signal).finally(() => {
          this.running.delete(task.key);
          void this.pump();
          this.notifyIdle();
        });
      }
    } finally {
      this.pumping = false;
    }
  }
}

export function shouldPauseSourceSearch(input: {
  sustainableCurrent: boolean;
  reliableBackups: number;
  manual: boolean;
}) {
  return (
    !input.manual &&
    input.sustainableCurrent &&
    input.reliableBackups >= PLAYBACK_SEARCH_DEFAULTS.reliableBackups
  );
}

function normalize(value: string | undefined) {
  return (value || '').normalize('NFKC').trim().toLocaleLowerCase();
}

export function playbackSessionKey(identity: PlaybackSessionIdentity) {
  return [
    normalize(identity.title),
    normalize(identity.year),
    normalize(identity.season),
    String(Math.max(0, identity.episode)),
  ].join('|');
}

export function shouldSearchMoreSources(input: {
  hasCurrent: boolean;
  sustainableLines: number;
  reliableBackups: number;
  searchExhausted: boolean;
  userRequested?: boolean;
}) {
  if (input.userRequested) return !input.searchExhausted;
  if (input.searchExhausted) return false;
  return (
    !input.hasCurrent ||
    input.sustainableLines === 0 ||
    input.reliableBackups < PLAYBACK_SEARCH_DEFAULTS.reliableBackups
  );
}

export function dedupeSearchSites<T extends { key?: string; api?: string }>(
  sites: T[],
) {
  const seen = new Set<string>();
  return sites.filter((site) => {
    const key = (site.api || site.key || '')
      .trim()
      .replace(/\/$/, '')
      .toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function takeSearchBatch<T>(
  sites: T[],
  offset: number,
  size = PLAYBACK_SEARCH_DEFAULTS.batchSites,
) {
  return sites.slice(offset, offset + Math.max(1, size));
}

export type PlaybackIntentKind =
  | 'initial'
  | 'episode-change'
  | 'auto-next'
  | 'history-resume'
  | 'manual-source'
  | 'automatic-recovery';

export type SourceSwitchResult =
  | 'success'
  | 'rejected'
  | 'cancelled'
  | 'failed';

export interface RecoveryTransaction {
  transactionId: number;
  sessionId: string;
  generation: number;
  startedAt: number;
  deadline: number;
  controller: AbortController;
  originalPosition: number;
  originalDuration?: number;
  // Replaced on each explicit seek. Identity invalidates pre-seek samples.
  userSeek?: { position: number; duration: number };
  attemptedTargets: Set<string>;
  activeTarget?: VerifiedSwitchTarget;
}

export function untilAborted<T>(work: Promise<T>, signal: AbortSignal) {
  return new Promise<T | undefined>((resolve, reject) => {
    const abort = () => resolve(undefined);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * One primary stream and at most one standby stream per title. Consumers may
 * start playing the first match while later results remain available to the
 * next episode and to recovery. Check the synchronous snapshot before opening
 * standby, including when React hasn't committed the last source update yet.
 */
export class TvboxPlaybackSearch {
  private readonly listeners = new Set<() => void>();
  private phase: 'primary' | 'fallback' = 'primary';
  pending = true;

  constructor(
    readonly sources: () => SearchResult[],
    private readonly lookup: (fallback: boolean) => Promise<void>,
  ) {}

  get waitingForPrimary() {
    return this.phase === 'primary' && this.pending;
  }

  notify() {
    this.listeners.forEach((listener) => listener());
  }

  private async run() {
    try {
      await this.lookup(this.phase === 'fallback');
    } finally {
      this.pending = false;
      this.notify();
    }
  }

  start() {
    return this.run();
  }

  requestStandbys() {
    if (this.pending || this.phase === 'fallback') return false;
    this.phase = 'fallback';
    this.pending = true;
    void this.run().catch(() => undefined);
    return true;
  }

  async waitForUpdate(signal: AbortSignal) {
    if (!this.pending || signal.aborted) return;
    let wake: () => void = () => undefined;
    const update = new Promise<void>((resolve) => {
      wake = resolve;
    });
    this.listeners.add(wake);
    try {
      await untilAborted(update, signal);
    } finally {
      this.listeners.delete(wake);
    }
  }

  async ensureCandidate(ready: () => boolean, signal: AbortSignal) {
    while (!signal.aborted && !ready()) {
      if (!this.pending && !this.requestStandbys()) break;
      await this.waitForUpdate(signal);
    }
  }
}

export class PlaybackSearchBudget {
  tvbox?: TvboxPlaybackSearch;
  firstRound = 0;
  offset = 0;
  readonly siteKeys = new Set<string>();
  readonly apiKeys = new Set<string>();

  get searched() {
    return this.firstRound + this.offset;
  }

  record(
    offset: number | null,
    total: number,
    sites?: Array<{ key: string; apiKey: string }>,
  ) {
    if (offset === null) this.firstRound = total;
    else this.offset = Math.max(this.offset, offset + total);
    for (const site of sites || []) {
      this.siteKeys.add(site.key);
      this.apiKeys.add(site.apiKey);
    }
  }

  url(query: string, offset?: number, year?: string, searchType?: string) {
    const params = new URLSearchParams({ q: query, playback: '1' });
    if (year && /^\d{4}$/.test(year)) params.set('year', year);
    if (this.tvbox) {
      params.set('phase', offset === undefined ? 'primary' : 'fallback');
      if (searchType === 'movie' || searchType === 'tv')
        params.set('stype', searchType);
    }
    if (offset !== undefined) {
      params.set('expand', '1');
      params.set('offset', String(offset));
      params.set(
        'remaining',
        String(PLAYBACK_SEARCH_DEFAULTS.maxSites - this.firstRound - offset),
      );
      for (const key of this.siteKeys) params.append('seenSite', key);
      for (const key of this.apiKeys) params.append('seenApi', key);
    }
    return '/api/search/ws?' + params;
  }
}
