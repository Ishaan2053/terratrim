import { Inject, Injectable } from '@nestjs/common';
import { CATALOG, type Catalog } from '../../core/ports.js';
import { Refused } from '../../core/refused.js';
import type { MetricName } from '../../core/types.js';
import { type CostRule, CostRuleFor, type CostRuleInput, type Proposal } from '../cost-rule.js';
import { INSTANCE_CAVEATS, instanceSaving, networkHeadroom, statusGuard } from './ec2.js';
import { LIST_PRICE_CAVEAT, load, percentGuard, projectCpu, projectPercent, smallerInstance, text } from './sizing.js';

/** Leaves room for page cache and allocation spikes. Running out of memory kills processes; it does not just slow them. */
const MAX_SUSTAINED_MEMORY = 80;
const MAX_PEAK_MEMORY = 90;

@Injectable()
@CostRuleFor({ kind: 'ec2' })
export class Ec2RightsizingRule implements CostRule {
  readonly metrics: readonly MetricName[] = [
    'cpu_percent',
    'memory_used_percent',
    'network_bytes_per_second',
    'status_check_failed',
  ];

  constructor(@Inject(CATALOG) private readonly catalog: Catalog) {}

  evaluate(input: CostRuleInput): Proposal {
    const { resource } = input;
    const { type, current, target } = smallerInstance(this.catalog, 'ec2', text(resource, 'instance_type'));

    const saving = instanceSaving(this.catalog, resource, type, target.type);

    const cpu = projectCpu(input, current, target);
    if (!input.series.some((s) => s.metric === 'memory_used_percent' && s.points.length > 0)) {
      throw new Refused(
        'missing-memory-metric',
        'No memory metric. Install the CloudWatch agent: CPU alone cannot justify a smaller instance. Windows is not supported',
      );
    }
    const memory = projectPercent(
      'Memory',
      load(input, 'memory_used_percent'),
      current.memoryGiB / target.memoryGiB,
      MAX_SUSTAINED_MEMORY,
      MAX_PEAK_MEMORY,
    );
    const network = networkHeadroom(input, current, target);
    const status = statusGuard(input);

    return {
      changes: [{ attribute: 'instance_type', from: type, to: target.type }],
      monthlySavingUsd: saving,
      evidence: [cpu.evidence, memory.evidence, network.evidence],
      caveats: [
        LIST_PRICE_CAVEAT,
        INSTANCE_CAVEATS.linux,
        INSTANCE_CAVEATS.networkAverages,
        INSTANCE_CAVEATS.restart,
        `EBS bandwidth and network interface limits of ${target.type} were not checked.`,
        ...network.caveats,
      ],
      guards: [
        percentGuard('cpu_percent', cpu.peak),
        percentGuard('memory_used_percent', memory.peak),
        status,
        ...network.guards,
      ],
    };
  }
}
