import { Inject, Injectable } from '@nestjs/common';
import type { ChangeState } from '../core/lifecycle.js';
import { CHANGE_STORE, type ChangePatch, type ChangeStore, CLOCK, type Clock, type Replan } from '../core/ports.js';
import type { Change } from '../core/types.js';
import { DomainEvents } from '../events/domain-events.js';
import { ChangeTransitioned, WorkflowNotice } from '../events/events.js';

/** Writes to the store first and announces second, and announces only what was really written. */
@Injectable()
export class ChangeRecorder {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(DomainEvents) private readonly events: DomainEvents,
  ) {}

  /** False if the change is already known. */
  propose(change: Change): boolean {
    if (!this.store.insert(change)) return false;
    this.events.publish(new ChangeTransitioned(change.id, change.createdAt, null, change.state, change.reason ?? ''));
    return true;
  }

  /** Does nothing if another process moved the change first. */
  move(change: Change, to: ChangeState, reason: string, patch?: ChangePatch): void {
    const at = this.clock.now();
    if (!this.store.transition(change.id, change.state, to, reason, at, patch)) return;
    this.events.publish(new ChangeTransitioned(change.id, at, change.state, to, reason));
  }

  /** The updated proposal, or null if another process moved it first. */
  replan(change: Change, next: Replan, reason: string): Change | null {
    const at = this.clock.now();
    if (!this.store.replan(change.id, next, reason, at)) return null;
    this.events.publish(new ChangeTransitioned(change.id, at, 'proposed', 'proposed', reason));
    return { ...change, ...next, reason, updatedAt: at };
  }

  /** Explains why a change stays where it is, once per explanation. */
  note(change: Change, reason: string): void {
    if (this.store.note(change.id, change.state, reason, this.clock.now())) {
      this.events.publish(new WorkflowNotice(reason, { changeId: change.id }));
    }
  }
}
