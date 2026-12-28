import { setImmediate } from 'node:timers/promises';

const MAX_BLOCK_MS = 50;
/** Three weeks of five-minute data for one resource take megabytes, and AWS limits the rate of requests. */
export const PARALLEL_READS = 8;

/** For loops that can take seconds. Await `pause` in each round, and the process goes on answering requests meanwhile. */
export class Pace {
  private since = performance.now();

  async pause(): Promise<void> {
    if (performance.now() - this.since < MAX_BLOCK_MS) return;
    await setImmediate();
    this.since = performance.now();
  }
}

/** `Promise.all` over `work`, but with bounded concurrency. Starts nothing new after a failure. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const queue = items.entries();
  let failed = false;
  const worker = async () => {
    for (const [index, item] of queue) {
      if (failed) return;
      try {
        results[index] = await work(item, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
