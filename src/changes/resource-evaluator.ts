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

  /** `resizes` spares whoever evaluates many resources from reading every finished change for each of them. */
  async evaluate(resource: ManagedResource, resizes = this.resizes()): Promise<RuleResult> {
    const { lookbackDays, periodSeconds } = this.options;
    const to = this.clock.now();
    const lookback = { from: to - lookbackDays * DAY_MS, to };
    const [{ changedAt, knownFrom }, tags] = await Promise.all([
      this.cloud.sizeHistory(resource, lookback, periodSeconds),
      this.cloud.tags(resource),
    ]);
    // Percentages measured on another size would be projected as if they came from this one.
    const from = Math.max(lookback.from, changedAt ?? 0, resizes.get(resource.address) ?? 0);
    const metrics = this.analysis.metricsFor(resource.kind);
    const series = await this.cloud.metrics(resource, metrics, { from, to }, periodSeconds);
    const certain = { from: Math.max(from, knownFrom), to };
    return this.analysis.evaluate({ resource, tags, series, range: { from, to }, certain });
  }

  /** When each address was last resized, from our own record: AWS forgets sooner than we look back. */
  resizes(): ReadonlyMap<string, number> {
    const latest = new Map<string, number>();
    for (const change of this.store.list({ states: [...KEPT_STATES, ...UNDONE_STATES] })) {
      const at = UNDONE_STATES.includes(change.state) ? change.updatedAt : (change.deployedAt ?? 0);
      for (const { resource } of change.recommendations) {
        latest.set(resource.address, Math.max(at, latest.get(resource.address) ?? 0));
      }
    }
    return latest;
  }
}
