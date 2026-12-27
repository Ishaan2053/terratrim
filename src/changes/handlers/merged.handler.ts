import { Inject, Injectable } from '@nestjs/common';
import { CHANGE_STORE, type ChangeStore, CLOCK, type Clock } from '../../core/ports.js';
import type { Change } from '../../core/types.js';
import { ChangeRecorder } from '../change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from '../changes.module-definition.js';
import { findLost, PlacementService } from '../placement.service.js';
import type { RunReads } from '../run-reads.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/** Waits until the user's own pipeline has applied the change everywhere. */
@Injectable()
@HandlesState('merged')
export class MergedHandler implements StateHandler {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
    @Inject(PlacementService) private readonly placement: PlacementService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(change: Change, reads: RunReads): Promise<void> {
    const places = await this.placement.locate(change, reads);
    const now = this.clock.now();
    const lost = findLost(places);
    if (lost) {
      this.recorder.move(change, 'superseded', lost.detail);
    } else if (places.every(({ placement }) => placement === 'target')) {
      this.recorder.move(change, 'watching', 'The new size is live on every affected resource', { deployedAt: now });
    } else if (now - this.mergedAt(change) >= this.options.deployDeadlineMs) {
      const waiting = places.find(({ placement }) => placement === 'pending');
      this.recorder.move(change, 'stalled', `Merged but not deployed in time. ${waiting?.detail ?? ''}`.trim());
    }
  }

  private mergedAt(change: Change): number {
    return this.store.events(change.id).find((event) => event.to === 'merged')?.at ?? change.updatedAt;
  }
}
