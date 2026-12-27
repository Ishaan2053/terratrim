import { Inject, Injectable } from '@nestjs/common';
import { CostAnalysisService } from '../analysis/cost-analysis.service.js';
import type { ChangeState } from '../core/lifecycle.js';
import { CHANGE_STORE, type ChangeStore, CLOCK, CLOUD, type Clock, type Cloud } from '../core/ports.js';
import { DAY_MS } from '../core/time.js';
import type { ManagedResource, RuleResult } from '../core/types.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';

/** The size we deployed is still there. */
const KEPT_STATES: readonly ChangeState[] = ['verified', 'inconclusive', 'revert_closed'];
/** The size changed a second time, at a moment we do not know but that is close to the end of the change. */
const UNDONE_STATES: readonly ChangeState[] = ['reverted', 'superseded'];

/** Measures a resource as it is now and asks the rules about it. */
@Injectable()
export class ResourceEvaluator {
  constructor(
    @Inject(CLOUD) private readonly cloud: Cloud,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CostAnalysisService) private readonly analysis: CostAnalysisService,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
  ) {}

  async evaluate(resource: ManagedResource): Promise<RuleResult> {
    const { lookbackDays, periodSeconds } = this.options;
    const to = this.clock.now();
    const lookback = { from: to - lookbackDays * DAY_MS, to };
    const { changedAt, knownFrom } = await this.cloud.sizeHistory(resource, lookback, periodSeconds);
    // Percentages measured on another size would be projected as if they came from this one.
    const from = Math.max(lookback.from, changedAt ?? 0, this.lastResize(resource.address));
    const [tags, series] = await Promise.all([
      this.cloud.tags(resource),
      this.cloud.metrics(resource, this.analysis.metricsFor(resource.kind), { from, to }, periodSeconds),
    ]);
    const certain = { from: Math.max(from, knownFrom), to };
    return this.analysis.evaluate({ resource, tags, series, range: { from, to }, certain });
  }

  /** From our own record: AWS forgets sooner than we look back. */
  private lastResize(address: string): number {
    const times = this.store
      .list({ states: [...KEPT_STATES, ...UNDONE_STATES] })
      .filter(({ recommendations }) => recommendations.some(({ resource }) => resource.address === address))
      .map(({ state, deployedAt, updatedAt }) => (UNDONE_STATES.includes(state) ? updatedAt : (deployedAt ?? 0)));
    return Math.max(0, ...times);
  }
}
