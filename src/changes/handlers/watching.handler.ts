import { Inject, Injectable } from '@nestjs/common';
import { JUDGE, type Judge, type Judgement } from '../../analysis/judge.js';
import { CLOCK, CLOUD, type Clock, type Cloud } from '../../core/ports.js';
import type { Change, Series } from '../../core/types.js';
import { messageOf } from '../../core/values.js';
import { ChangeRecorder } from '../change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from '../changes.module-definition.js';
import { findLost, type PlacedResource, PlacementService } from '../placement.service.js';
import { required } from '../proposal.js';
import type { RunReads } from '../run-reads.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/** One resource in trouble decides for the whole change, and none may still be undecided when it is called healthy. */
const WORST_FIRST = ['regressed', 'waiting', 'inconclusive', 'healthy'] as const;

/** Compares the deployed resources with what was projected, until there is a verdict. */
@Injectable()
@HandlesState('watching')
export class WatchingHandler implements StateHandler {
  constructor(
    @Inject(CLOUD) private readonly cloud: Cloud,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JUDGE) private readonly judge: Judge,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
    @Inject(PlacementService) private readonly placement: PlacementService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(change: Change, reads: RunReads): Promise<void> {
    const deployedAt = required(change.deployedAt, 'deployment time');
    const places = await this.placement.locate(change, reads);
    const lost = findLost(places);
    if (lost) {
      this.recorder.move(change, 'superseded', lost.detail);
      return;
    }

    const now = this.clock.now();
    const results = await Promise.all(places.map((place) => this.judgeOne(place, deployedAt, now)));
    const worst = WORST_FIRST.map((verdict) => results.find((result) => result.verdict === verdict)).find(Boolean);
    if (worst?.verdict === 'regressed') this.recorder.move(change, 'regressed', worst.reason);
    else if (worst?.verdict === 'inconclusive') this.recorder.move(change, 'inconclusive', worst.reason);
    else if (worst?.verdict === 'healthy') this.recorder.move(change, 'verified', worst.reason);
  }

  private async judgeOne({ resource, guards }: PlacedResource, deployedAt: number, now: number): Promise<Judgement> {
    const { periodSeconds, soakMs, watchDeadlineMs: deadlineMs } = this.options;
    const names = [...new Set(guards.map((guard) => guard.metric))];
    let series: Series[];
    try {
      series = await this.cloud.metrics(resource, names, { from: deployedAt, to: now }, periodSeconds);
    } catch (error) {
      // Until the deadline the next tick tries again. After it, metrics nobody can read are missing data like any other.
      if (now - deployedAt < deadlineMs) throw error;
      const reason = `${resource.address}: metrics could not be read before the deadline: ${messageOf(error)}`;
      return { verdict: 'inconclusive', reason };
    }
    const { verdict, reason } = this.judge({ guards, series, deployedAt, now, soakMs, deadlineMs });
    return { verdict, reason: `${resource.address}: ${reason}` };
  }
}
