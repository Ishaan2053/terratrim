import type { ChangeState } from '../core/lifecycle.js';
import type { ChangeEvent } from '../core/types.js';

export const EVENT = {
  changeTransitioned: 'change.transitioned',
  notice: 'workflow.notice',
  failure: 'workflow.failure',
} as const;

/** Mirrors the event that was stored. `from` is null for a new change, and equals `to` when it was planned again. */
export class ChangeTransitioned implements ChangeEvent {
  readonly name = EVENT.changeTransitioned;

  constructor(
    readonly changeId: string,
    readonly at: number,
    readonly from: ChangeState | null,
    readonly to: ChangeState,
    readonly reason: string,
  ) {}
}

interface About {
  changeId?: string;
  address?: string;
}

/** Something people may want to know that is not a lifecycle move. */
export class WorkflowNotice {
  readonly name = EVENT.notice;

  constructor(
    readonly message: string,
    readonly about: Readonly<About> = {},
  ) {}
}

/** One resource or change failed. The run carried on with the others. */
export class WorkflowFailure {
  readonly name = EVENT.failure;

  constructor(
    readonly message: string,
    readonly about: Readonly<About> = {},
  ) {}
}

export type DomainEvent = ChangeTransitioned | WorkflowNotice | WorkflowFailure;
