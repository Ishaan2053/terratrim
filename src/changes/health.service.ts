import { Inject, Injectable } from '@nestjs/common';
import { JUDGE, type Judge, type Judgement } from '../analysis/judge.js';
import { mapLimit, PARALLEL_READS } from '../core/concurrency.js';
import { CLOCK, CLOUD, type Clock, type Cloud } from '../core/ports.js';
import type { Series } from '../core/types.js';
import { messageOf } from '../core/values.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';
import type { PlacedResource } from './places.js';
import { required } from './proposal.js';

/** One resource in trouble decides for the whole change, and none may still be undecided when it is called healthy. */
const WORST_FIRST = ['regressed', 'waiting', 'inconclusive', 'healthy'] as const;

/** Compares deployed resources with what was projected. */
@Injectable()
export class HealthService {
  constructor(
    @Inject(CLOUD) private readonly cloud: Cloud,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JUDGE) private readonly judge: Judge,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
  ) {}

  /** Rejects if metrics cannot be read, unless another resource has already regressed. */
  async check(places: readonly PlacedResource[]): Promise<Judgement> {
    const results = await mapLimit(places, PARALLEL_READS, async (place) => {
      const [result] = await Promise.allSettled([this.checkOne(place)]);
      return result;
    });
    const judged = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    const worst = WORST_FIRST.map((verdict) => judged.find((item) => item.verdict === verdict)).find(Boolean);
    if (worst?.verdict === 'regressed') return worst;
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    return worst ?? { verdict: 'waiting', reason: 'Nothing is deployed' };
  }

  private async checkOne({ resource, guards, placement, detail, deployment }: PlacedResource): Promise<Judgement> {
    if (placement === 'missing') return { verdict: 'waiting', reason: detail };
    const { periodSeconds, soakMs, watchDeadlineMs } = this.options;
    const since = required(deployment.runningSince, 'start of the watch');
    // A replacement starts the watch again but does not extend it, or frequent ones would keep it going for ever.
    const deadlineMs = watchDeadlineMs - (since - required(deployment.deployedAt, 'deployment time'));
    const now = this.clock.now();
    const names = [...new Set(guards.map((guard) => guard.metric))];
    let series: Series[];
    try {
      series = await this.cloud.metrics(resource, names, { from: since, to: now }, periodSeconds);
    } catch (error) {
      // Until the deadline the next tick tries again. After it, metrics nobody can read are missing data like any other.
      if (now - since < deadlineMs) throw error;
      const reason = `${resource.address}: metrics could not be read before the deadline: ${messageOf(error)}`;
      return { verdict: 'inconclusive', reason };
    }
    const { verdict, reason } = this.judge({ guards, series, deployedAt: since, now, soakMs, deadlineMs });
    return { verdict, reason: `${resource.address}: ${reason}` };
  }
}
