import { Inject, Injectable } from '@nestjs/common';
import type { Change } from '../../core/types.js';
import { ChangeRecorder } from '../change-recorder.js';
import { HealthService } from '../health.service.js';
import { PlacementService } from '../placement.service.js';
import { deployedOf, describePlaces, endingOf } from '../places.js';
import type { RunReads } from '../run-reads.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/** Watches the resources that run at the new size, until there is a verdict or none of them does any more. */
@Injectable()
@HandlesState('watching')
export class WatchingHandler implements StateHandler {
  constructor(
    @Inject(PlacementService) private readonly placement: PlacementService,
    @Inject(HealthService) private readonly health: HealthService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(change: Change, reads: RunReads): Promise<void> {
    const places = await this.placement.locate(change, reads);
    const deployed = deployedOf(places);
    if (deployed.length === 0) {
      const { state, reason } = endingOf(places);
      this.recorder.move(change, state, reason);
      return;
    }

    this.recorder.note(change, describePlaces(places));
    const { verdict, reason } = await this.health.check(deployed);
    // Whoever reads the verdict must know which resources it does not cover.
    const covered = deployed.length < places.length ? `${reason}. ${describePlaces(places)}` : reason;
    if (verdict === 'regressed') this.recorder.move(change, 'regressed', reason);
    else if (verdict === 'inconclusive') this.recorder.move(change, 'inconclusive', covered);
    else if (verdict === 'healthy') this.recorder.move(change, 'verified', covered);
  }
}
