export const HTTP_LANES = {
  media: { active: 12, waiting: 96 },
  recovery: { active: 8, waiting: 96 },
  interactive: { active: 32, waiting: 256 },
  maintenance: { active: 6, waiting: 48 },
  subscription: { active: 2, waiting: 24 },
} as const;

export type HttpLane = keyof typeof HTTP_LANES;

export class PublicHttpError extends Error {
  constructor(
    readonly code:
      | 'unsafe'
      | 'timeout'
      | 'cancelled'
      | 'overloaded'
      | 'limit'
      | 'redirect'
      | 'network'
      | 'encoding',
  ) {
    super(code);
  }
}

// Also usable by the shared (browser-safe) health model.
export function isLocalHttpFailure(error: unknown) {
  return (
    error instanceof PublicHttpError &&
    (error.code === 'overloaded' || error.code === 'cancelled')
  );
}

export function createHttpLane(maxActive: number, maxWaiting: number) {
  let active = 0;
  const waiting = new Set<() => void>();
  function grant() {
    active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      waiting.values().next().value?.();
    };
  }
  return (signal: AbortSignal): Promise<() => void> => {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (active < maxActive) return Promise.resolve(grant());
    if (waiting.size >= maxWaiting)
      return Promise.reject(new PublicHttpError('overloaded'));
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        waiting.delete(start);
        signal.removeEventListener('abort', cancel);
      };
      const start = () => {
        cleanup();
        resolve(grant());
      };
      const cancel = () => {
        cleanup();
        reject(new PublicHttpError('overloaded'));
      };
      waiting.add(start);
      signal.addEventListener('abort', cancel, { once: true });
    });
  };
}
