/** Shared background task queue; administrator edits remain free during network work. */
let queue: Promise<unknown> = Promise.resolve();
export function enqueueSourceTask<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => undefined);
  return run;
}
