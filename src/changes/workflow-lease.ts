import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { CHANGE_STORE, type ChangeStore, CLOCK, type Clock } from '../core/ports.js';
import { MINUTE_MS } from '../core/time.js';
import { messageOf } from '../core/values.js';
import { DomainEvents } from '../events/domain-events.js';
import { WorkflowFailure, WorkflowNotice } from '../events/events.js';

/** Longer than the slowest single call: the GitHub client may wait out three rate limits of two minutes each. */
export const LEASE_MS = 10 * MINUTE_MS;

/** Ends the whole run, unlike any other error, which only ends the step it came from. */
export class LeaseLost extends Error {}

/** One run at a time: runs in this process queue up, and the lease keeps other processes out. */
@Injectable()
export class WorkflowLease {
  private readonly owner = randomUUID();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(DomainEvents) private readonly events: DomainEvents,
  ) {}

  exclusively(run: () => Promise<void>): Promise<void> {
    const result = this.queue.then(() => this.hold(run));
    this.queue = result.catch(() => {});
    return result;
  }

  /** Call before every effect that must not happen twice, and at least once per `LEASE_MS`. */
  renew(): void {
    if (!this.acquire()) throw new LeaseLost('Stopped early: another process took over');
  }

  private async hold(run: () => Promise<void>): Promise<void> {
    if (!this.acquire()) {
      this.events.publish(new WorkflowNotice('Another process is already working on this database'));
      return;
    }
    try {
      await run();
    } catch (error) {
      if (!(error instanceof LeaseLost)) throw error;
      this.events.publish(new WorkflowNotice(error.message));
    } finally {
      this.release();
    }
  }

  private acquire(): boolean {
    return this.store.acquireLease(this.owner, this.clock.now(), LEASE_MS);
  }

  private release(): void {
    try {
      this.store.releaseLease(this.owner);
    } catch (error) {
      // It expires by itself, and throwing here would hide the error that got us here.
      this.events.publish(new WorkflowFailure(`Could not release the lease: ${messageOf(error)}`));
    }
  }
}
