import { Inject, Injectable } from '@nestjs/common';
import { CATALOG, type Catalog } from '../../core/ports.js';
import { Refused } from '../../core/refused.js';
import type { MetricName } from '../../core/types.js';
import { type CostRule, CostRuleFor, type CostRuleInput, type Proposal } from '../cost-rule.js';
import { INSTANCE_CAVEATS, instanceSaving, networkHeadroom, statusGuard } from './ec2.js';
import { LIST_PRICE_CAVEAT, percentGuard, projectCpu, text } from './sizing.js';

/**
 * Newer families for the same work. Only pairs where both sides are x86-64 on Nitro, so the image already has the ENA and
 * NVMe drivers it needs, and where the newer family has at least the baseline network and EBS bandwidth of the older one
 * at every size they share. docs/rules.md has the sources and the pairs left out, such as m4 to m5 and m5 to m6i.
 */
const SUCCESSORS: Record<string, string> = { m5: 'm6a', c5: 'c6a', r5: 'r6a' };
/** The one size where the newer family guarantees less of something: baseline EBS IOPS. */
const FEWER_IOPS = 'c5.large';

@Injectable()
@CostRuleFor({ kind: 'ec2', order: 1 })
export class Ec2GenerationRule implements CostRule {
  readonly metrics: readonly MetricName[] = ['cpu_percent', 'network_bytes_per_second', 'status_check_failed'];

  constructor(@Inject(CATALOG) private readonly catalog: Catalog) {}

  evaluate(input: CostRuleInput): Proposal {
    const { resource } = input;
    const type = text(resource, 'instance_type');
    const current = type === null ? null : this.catalog.ec2(type);
    if (type === null || !current) throw new Refused('unknown-type', `${type ?? 'The instance type'} is not known`);
    const family = Object.hasOwn(SUCCESSORS, current.family) ? SUCCESSORS[current.family] : undefined;
    const size = type.slice(current.family.length + 1);
    if (family === undefined || size.startsWith('metal')) {
      throw new Refused('already-right-sized', `No newer generation to suggest for ${type}`);
    }
    const target = this.catalog.ec2(`${family}.${size}`);
    if (!target || target.vcpu !== current.vcpu || target.memoryGiB !== current.memoryGiB) {
      throw new Refused('already-right-sized', `${family} has no size equal to ${type}`);
    }

    const saving = instanceSaving(this.catalog, resource, type, target.type);
    // Nothing shrinks, but a vCPU of another processor is not the same vCPU. A busy instance has no room for the difference.
    const cpu = projectCpu(input, current, target);
    const network = networkHeadroom(input, current, target);
    const status = statusGuard(input);

    return {
      changes: [{ attribute: 'instance_type', from: type, to: target.type }],
      monthlySavingUsd: saving,
      evidence: [
        { label: 'Processor', observed: 'Intel Xeon', projected: 'AMD EPYC, 3rd generation' },
        { label: 'Size', observed: `${current.vcpu} vCPU, ${current.memoryGiB} GiB`, projected: 'the same' },
        cpu.evidence,
        network.evidence,
      ],
      caveats: [
        LIST_PRICE_CAVEAT,
        `Reserved Instances and EC2 Instance Savings Plans for ${current.family} do not cover ${family}. With one of those, this change can raise the bill until it ends.`,
        INSTANCE_CAVEATS.linux,
        `${family} uses AMD processors. They run the same x86-64 programs, but have no AVX-512. Test software that is tuned or licensed for Intel.`,
        'The CPU projection assumes that a vCPU does the same work on both processors.',
        `AWS recommends the ENA Linux driver 2.2.9g or later, or a recent kernel, on ${family}. Older images run, but with a slower network.`,
        `Not every Availability Zone offers ${target.type}. Check yours before merging: the instance is stopped before its type changes.`,
        ...(type === FEWER_IOPS
          ? [`${target.type} guarantees 3600 EBS IOPS, ${type} 4000. Its burst limit is higher.`]
          : []),
        INSTANCE_CAVEATS.networkAverages,
        INSTANCE_CAVEATS.restart,
        ...network.caveats,
      ],
      guards: [percentGuard('cpu_percent', cpu.peak), status, ...network.guards],
    };
  }
}
