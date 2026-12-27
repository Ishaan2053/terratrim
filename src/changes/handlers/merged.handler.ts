import { Inject, Injectable } from '@nestjs/common';
import { CHANGE_STORE, type ChangeStore, CLOCK, type Clock } from '../../core/ports.js';
import type { Change } from '../../core/types.js';
import { ChangeRecorder } from '../change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from '../changes.module-definition.js';
import { HealthService } from '../health.service.js';
import { PlacementService } from '../placement.service.js';
import { deployedOf, describePlaces, endingOf, type PlacedResource } from '../places.js';
import type { RunReads } from '../run-reads.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/**
 * Waits until the user's own pipeline has applied the change everywhere. Resources that already have the new size are
 * watched meanwhile, because an apply can stop halfway.
 */
@Injectable()
@HandlesState('merged')
export class MergedHandler implements StateHandler {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
    @Inject(PlacementService) private readonly placement: PlacementService,
    @Inject(HealthService) private readonly health: HealthService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(change: Change, reads: RunReads): Promise<void> {
    const places = await this.placement.locate(change, reads);
    const deployed = deployedOf(places);
    const overdue = this.clock.now() - this.mergedAt(change) >= this.options.deployDeadlineMs;
    const waiting = !overdue && places.some(({ placement }) => placement === 'pending');

    if (!waiting) {
      if (deployed.length === 0) this.end(change, places);
      else this.recorder.move(change, 'watching', describePlaces(places), { deployedAt: lastDeployment(deployed) });
      return;
    }
    if (places.some(({ placement }) => placement !== 'pending')) this.recorder.note(change, describePlaces(places));
    if (deployed.length === 0) return;
    const { verdict, reason } = await this.health.check(deployed);
    if (verdict === 'regressed') {
      this.recorder.move(change, 'regressed', reason, { deployedAt: lastDeployment(deployed) });
    }
  }

  private end(change: Change, places: readonly PlacedResource[]): void {
    const { state, reason } = endingOf(places);
    const pending = places.find(({ placement }) => placement === 'pending');
    if (pending && state !== 'reverted') {
      this.recorder.move(change, 'stalled', `Merged but not deployed in time. ${pending.detail}`);
    } else this.recorder.move(change, state, reason);
  }

  private mergedAt(change: Change): number {
    return this.store.events(change.id).find((event) => event.to === 'merged')?.at ?? change.updatedAt;
  }
}

function lastDeployment(deployed: readonly PlacedResource[]): number {
  return Math.max(...deployed.map(({ deployment }) => deployment.deployedAt ?? 0));
}
