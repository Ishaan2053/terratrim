import { Inject, Injectable } from '@nestjs/common';
import { CostAnalysisService } from '../analysis/cost-analysis.service.js';
import { CLOCK, CLOUD, type Clock, type Cloud } from '../core/ports.js';
import { DAY_MS } from '../core/time.js';
import type { ManagedResource, RuleResult } from '../core/types.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';

/** Measures a resource as it is now and asks the rules about it. */
@Injectable()
export class ResourceEvaluator {
  constructor(
    @Inject(CLOUD) private readonly cloud: Cloud,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CostAnalysisService) private readonly analysis: CostAnalysisService,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
  ) {}

  async evaluate(resource: ManagedResource): Promise<RuleResult> {
    const { lookbackDays, periodSeconds } = this.options;
    const to = this.clock.now();
    const range = { from: to - lookbackDays * DAY_MS, to };
    const [tags, series] = await Promise.all([
      this.cloud.tags(resource),
      this.cloud.metrics(resource, this.analysis.metricsFor(resource.kind), range, periodSeconds),
    ]);
    return this.analysis.evaluate({ resource, tags, series, range });
  }
}
