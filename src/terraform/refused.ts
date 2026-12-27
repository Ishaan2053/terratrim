import type { RefusalCode } from '../core/types.js';

/** Thrown while tracing, and always turned into a refusal before it leaves this directory. */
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
