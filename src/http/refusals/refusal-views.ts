import { Inject, Injectable } from '@nestjs/common';
import { CHANGE_STORE, type ChangeStore } from '../../core/ports.js';
import type { Refusal } from '../../core/types.js';

/** Refusals as the outside sees them. */
@Injectable()
export class RefusalViews {
  constructor(@Inject(CHANGE_STORE) private readonly store: ChangeStore) {}

  /** An error message can quote AWS, account numbers included, so it stays in the log. */
  all(): Refusal[] {
    return this.store
      .refusals()
      .map((refusal) =>
        refusal.code === 'evaluation-failed' ? { ...refusal, detail: 'Could not be evaluated, see the log' } : refusal,
      );
  }
}
