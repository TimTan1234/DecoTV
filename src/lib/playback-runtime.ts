import type { PlaybackProbeResult } from './playback-probe';

type Job = { foreground: boolean; start: () => void };
type SharedProbe = {
  promise: Promise<PlaybackProbeResult>;
  job: Job;
  lifetime: AbortController;
  waiters: number;
};

/** 测速请求最多排队这么久；客户端的等待时间要包含这一段。 */
export const PROBE_QUEUE_WAIT_MS = 4000;
type Activity = boolean | 'starting' | 'waiting';
type Session = {
  at: number;
  mbps: number | null;
  user: string;
  activity: Activity;
};
type Observation = { hd: number; sd: number; failed: number };

export class PlaybackRuntime {
  private running = 0;
  private background = 0;
  private cache = new Map<
    string,
    { expires: number; value: PlaybackProbeResult }
  >();
  private pending = new Map<string, SharedProbe>();
  private queue: Job[] = [];
  private sessions = new Map<string, Session>();
  private observations = new Map<string, Observation>();
  private hits = 0;
  private merged = 0;

  report(
    id: string,
    user: string,
    mbps: number | null,
    activity: Activity,
    now = Date.now(),
  ) {
    this.trim(now);
    if (!activity) this.sessions.delete(id);
    else if (this.sessions.has(id) || this.sessions.size < 500)
      this.sessions.set(id, {
        at: now,
        mbps: activity === true ? mbps : null,
        user,
        activity,
      });
  }

  private trim(now: number) {
    for (const [id, session] of this.sessions)
      if (now - session.at >= 30000) this.sessions.delete(id);
  }

  observe(source: string, height: number, failed: boolean, now = Date.now()) {
    if (!source || source === 'private_library') return;
    const stats = this.observations.get(source) || { hd: 0, sd: 0, failed: 0 };
    if (failed) stats.failed = now + 10 * 60000;
    if (height >= 720) stats.hd = now + 86400000;
    else if (height > 0) stats.sd = now + 86400000;
    if (this.observations.size >= 2000)
      this.observations.delete(this.observations.keys().next().value as string);
    this.observations.set(source, stats);
  }

  hints(source: string, now = Date.now()) {
    const stats = this.observations.get(source);
    return {
      cooling: Boolean(stats && stats.failed > now),
      observedHeight:
        stats && stats.hd > now ? 720 : stats && stats.sd > now ? 480 : 0,
    };
  }

  snapshot(now = Date.now()) {
    this.trim(now);
    const sessions = Array.from(this.sessions.values());
    return {
      sessions: sessions.length,
      starting: sessions.filter((s) => s.activity === 'starting').length,
      waiting: sessions.filter((s) => s.activity === 'waiting').length,
      users: new Set(sessions.map((s) => s.user)).size,
      measured: sessions.filter((s) => s.mbps !== null).length,
      mbps: sessions.reduce((sum, s) => sum + (s.mbps ?? 0), 0),
      running: this.running,
      queued: this.queue.length,
      hits: this.hits,
      merged: this.merged,
    };
  }

  private drain() {
    this.trim(Date.now());
    while (this.running < 3 && this.queue.length) {
      const index = this.queue.findIndex((j) => j.foreground);
      if (index < 0 && this.background >= (this.sessions.size ? 1 : 2)) break;
      const [job] = this.queue.splice(Math.max(index, 0), 1);
      this.running++;
      if (!job.foreground) this.background++;
      job.start();
    }
  }

  // 空 key 的私有流也受并发约束，但不进入共享缓存和合并表。
  // 排队和实际测速分开计时：排队等待超过 queueTimeout 时放弃，开始测速后仍有完整的 timeout。
  probe(
    key: string,
    foreground: boolean,
    timeout: number,
    run: (
      timeoutMs: number,
      signal: AbortSignal,
    ) => Promise<PlaybackProbeResult>,
    refresh = false,
    queueTimeout = timeout,
    signal?: AbortSignal,
  ): Promise<PlaybackProbeResult> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const start = Date.now();
    const cached = this.cache.get(key);
    if (!refresh && cached && cached.expires > start) {
      this.hits++;
      return Promise.resolve(cached.value);
    }
    if (refresh) this.cache.delete(key);
    const existing = this.pending.get(key);
    if (existing && !existing.lifetime.signal.aborted) {
      this.merged++;
      if (foreground && this.queue.includes(existing.job)) {
        existing.job.foreground = true;
        this.drain();
      }
      return this.waitForProbe(existing, signal);
    }
    const lifetime = new AbortController();
    const { promise, job } = this.schedule(
      foreground,
      timeout,
      (remaining) => run(remaining, lifetime.signal),
      queueTimeout,
      lifetime.signal,
    );
    const probe = { promise, job, lifetime, waiters: 0 };
    if (key) {
      this.pending.set(key, probe);
      const forget = () => {
        if (this.pending.get(key) === probe) this.pending.delete(key);
      };
      void promise.then((value) => {
        forget();
        if (lifetime.signal.aborted || value.status !== 'ok') return;
        if (this.cache.size >= 256)
          this.cache.delete(this.cache.keys().next().value as string);
        this.cache.set(key, { expires: Date.now() + 45000, value });
      }, forget);
    }
    return this.waitForProbe(probe, signal);
  }

  private waitForProbe(probe: SharedProbe, signal?: AbortSignal) {
    probe.waiters += 1;
    if (!signal) {
      const release = () => {
        probe.waiters -= 1;
      };
      void probe.promise.then(release, release);
      return probe.promise;
    }
    return new Promise<PlaybackProbeResult>((resolve, reject) => {
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', cancel);
        probe.waiters -= 1;
      };
      const cancel = () => {
        cleanup();
        if (!probe.waiters) probe.lifetime.abort();
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      void probe.promise.then(
        (value) => {
          if (signal?.aborted) return;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (signal?.aborted) return;
          cleanup();
          reject(error);
        },
      );
    });
  }

  backgroundCheck<T>(run: () => Promise<T>) {
    return this.schedule(false, 30000, run).promise;
  }

  private schedule<T>(
    foreground: boolean,
    timeout: number,
    run: (timeoutMs: number) => Promise<T>,
    queueTimeout = timeout,
    signal?: AbortSignal,
  ) {
    const job: Job = { foreground, start: () => undefined };
    const promise = new Promise<T>((resolve, reject) => {
      if (this.queue.length >= 96) {
        reject(new Error('测速队列已满'));
        return;
      }
      const remove = (error: unknown) => {
        const index = this.queue.indexOf(job);
        if (index < 0) return;
        this.queue.splice(index, 1);
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        reject(error);
      };
      const cancel = () => remove(signal?.reason);
      const timer = setTimeout(
        () => remove(new Error('等待测速超时')),
        queueTimeout,
      );
      signal?.addEventListener('abort', cancel, { once: true });
      job.start = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        Promise.resolve()
          .then(() => run(timeout))
          .finally(() => {
            this.running--;
            if (!job.foreground) this.background--;
            this.drain();
          })
          .then(resolve, reject);
      };
      this.queue.push(job);
      this.drain();
    });
    return { promise, job };
  }
}

// Next 的多个路由可能有独立模块实例，共用当前 Node 进程的状态。
const globals = globalThis as typeof globalThis & {
  decoPlayback?: PlaybackRuntime;
};
export const playbackRuntime = (globals.decoPlayback ??= new PlaybackRuntime());
