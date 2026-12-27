import type { RefusalCode } from './types.js';

/** Thrown by rules and while tracing, and always turned into a `Refusal`. The message is its detail. */
export class Refused extends Error {
  constructor(
    readonly code: RefusalCode,
    detail: string,
  ) {
    super(detail);
  }
}

export function attempt<T>(work: () => T): T | Refused {
  try {
    return work();
  } catch (error) {
    if (error instanceof Refused) return error;
    throw error;
  }
}
