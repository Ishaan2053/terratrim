import { Inject, Injectable } from '@nestjs/common';
import { Pace } from '../core/concurrency.js';
import { HANDLED_STATES } from '../core/lifecycle.js';
import { CHANGE_STORE, type ChangeStore } from '../core/ports.js';
import { messageOf } from '../core/values.js';
import { DomainEvents } from '../events/domain-events.js';
import { WorkflowFailure } from '../events/events.js';
import { RunReadsFactory } from './run-reads.js';
import type { RunSummary } from './run-summary.js';
import { StateHandlerRegistry } from './state-handler.registry.js';
import { LeaseLost, WorkflowLease } from './workflow-lease.js';

/** Moves every unfinished change forward by at most one state per tick. One that fails does not hold up the others. */
@Injectable()
export class ChangeWorkflow {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(WorkflowLease) private readonly lease: WorkflowLease,
    @Inject(RunReadsFactory) private readonly reads: RunReadsFactory,
    @Inject(StateHandlerRegistry) private readonly handlers: StateHandlerRegistry,
    @Inject(DomainEvents) private readonly events: DomainEvents,
  ) {}

  /** Null if another process is at work. */
  advance(): Promise<RunSummary | null> {
    return this.lease.exclusively(() => this.run());
  }

  private async run(): Promise<RunSummary> {
    const reads = this.reads.create();
    const ids = this.store.ids(HANDLED_STATES);
    let failed = 0;
    const pace = new Pace();
    for (const id of ids) {
      await pace.pause();
      this.lease.renew();
      try {
        const change = this.store.get(id);
        if (change) await this.handlers.for(change.state)?.handle(change, reads);
      } catch (error) {
        if (error instanceof LeaseLost) throw error;
        failed++;
        this.events.publish(new WorkflowFailure(messageOf(error), { changeId: id }));
      }
    }
    return { checked: ids.length, failed };
  }
}
