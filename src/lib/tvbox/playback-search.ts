import type { SearchResult } from '../types';

export const PLAYBACK_BRIDGE_BUDGET_MS = 12_000;

// Give other sites a head start before scheduling second and third details.
// Never let a single stalled plugin hold up all the remaining candidates.
export function createFirstDetailGate(pending: number) {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    if (--pending === 0) {
      clearTimeout(timer);
      release();
    } else if (!timer) {
      timer = setTimeout(release, 750);
    }
    return ready;
  };
}

type Reason =
  | 'timeout'
  | 'local-overload'
  | 'adapter-overload'
  | 'circuit-open'
  | 'search-error'
  | 'detail-error';

// One instance per site. Only expose counters and fixed
// categories, including a snapshot if the route expires during an RPC.
export class BridgeSearchStats {
  private stage?: 'search' | 'detail';
  private started = 0;
  private queued?: number;
  queueMs = 0;
  searchMs = 0;
  detailMs = 0;
  searchHits = 0;
  detailSucceeded = 0;
  cacheStatus: 'hit' | 'partial-hit' | 'miss' = 'miss';
  partialReason?: Reason;

  start(stage: 'search' | 'detail') {
    this.stage = stage;
    this.started = Date.now();
  }

  queue = (waiting: boolean) => {
    if (waiting) this.queued = Date.now();
    else if (this.queued !== undefined) {
      this.queueMs += Date.now() - this.queued;
      this.queued = undefined;
    }
  };

  end() {
    if (this.stage) {
      const elapsed = Date.now() - this.started;
      if (this.stage === 'search') this.searchMs += elapsed;
      else this.detailMs += elapsed;
      this.stage = undefined;
    }
  }

  toJSON() {
    const now = Date.now();
    return {
      queueMs:
        this.queueMs + (this.queued === undefined ? 0 : now - this.queued),
      searchMs:
        this.searchMs + (this.stage === 'search' ? now - this.started : 0),
      detailMs:
        this.detailMs + (this.stage === 'detail' ? now - this.started : 0),
      searchHits: this.searchHits,
      detailSucceeded: this.detailSucceeded,
      cacheStatus: this.cacheStatus,
      partialReason: this.stage ? 'timeout' : this.partialReason,
    };
  }
}

export interface PlaybackBridgeSearch {
  year: string;
  stats: BridgeSearchStats;
  firstDetailDone: () => Promise<void>;
  emit: (result: SearchResult) => Promise<void>;
}
