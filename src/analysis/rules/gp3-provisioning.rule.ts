import { Inject, Injectable } from '@nestjs/common';
import { CATALOG, type Catalog } from '../../core/ports.js';
import { Refused } from '../../core/refused.js';
import type { AttributeChange, ManagedResource, MetricName } from '../../core/types.js';
import { nestedBlock } from '../../terraform/root-volume.js';
import { type CostRule, CostRuleFor, type CostRuleInput, type Proposal } from '../cost-rule.js';
import {
  BUSIEST_MINUTE_CAVEAT,
  GP3_BASE_IOPS,
  GP3_BASE_THROUGHPUT,
  GP3_THROUGHPUT_PER_IOPS,
  gp3Cost,
  MODIFICATION_CAVEAT,
  observedPeaks,
  provision,
  volumeOf,
} from './gp3.js';
import { arrivalGuard, guard, LIST_PRICE_CAVEAT, monthlySaving, round, SATURATED_SHARE } from './sizing.js';

/**
 * Lowers what a gp3 volume pays for beyond the baseline and does not use. AWS does this in place:
 * https://docs.aws.amazon.com/ebs/latest/userguide/requesting-ebs-volume-modifications.html
 */
@Injectable()
@CostRuleFor({ kind: 'ebs', order: 1 })
export class Gp3ProvisioningRule implements CostRule {
  readonly metrics: readonly MetricName[] = [
    'volume_iops',
    'volume_throughput_mibps',
    'volume_peak_iops',
    'volume_peak_throughput_mibps',
  ];

  constructor(@Inject(CATALOG) private readonly catalog: Catalog) {}

  evaluate(input: CostRuleInput): Proposal {
    const { resource } = input;
    const { size, prices } = volumeOf(this.catalog, resource, 'gp3');
    const now = {
      iops: provisioned(resource, 'iops', GP3_BASE_IOPS),
      throughput: provisioned(resource, 'throughput', GP3_BASE_THROUGHPUT),
    };
    if (now.iops === GP3_BASE_IOPS && now.throughput === GP3_BASE_THROUGHPUT) {
      throw new Refused('already-right-sized', 'gp3 at its included 3000 IOPS and 125 MiB/s');
    }

    const peak = observedPeaks(input);
    if (!peak.minute) {
      throw new Refused(
        'insufficient-data',
        'Not enough data on the busiest minute of the volume, without which neither its bursts nor throttling would show',
      );
    }
    const throughput = Math.min(
      now.throughput,
      Math.max(GP3_BASE_THROUGHPUT, provision(peak.throughput, now.throughput)),
    );
    const iops = Math.min(
      now.iops,
      Math.max(GP3_BASE_IOPS, provision(peak.iops, now.iops), Math.ceil(throughput / GP3_THROUGHPUT_PER_IOPS)),
    );
    const lowersIops = iops < now.iops;
    const lowersThroughput = throughput < now.throughput;
    if (!lowersIops && !lowersThroughput) {
      throw new Refused(
        'already-right-sized',
        `Peaks of ${round(peak.iops)} IOPS and ${round(peak.throughput)} MiB/s need the provisioned ${iops} IOPS and ${throughput} MiB/s`,
      );
    }
    // For a root volume the provider sends only what differs from state. AWS documents that it keeps the throughput then, but
    // the provider's own code for aws_ebs_volume says that it does not and repeats it. A silent drop would pass the watch:
    // https://github.com/hashicorp/terraform-provider-aws/blob/main/internal/service/ec2/ebs_volume.go
    if (nestedBlock(resource) !== null && lowersIops && !lowersThroughput && throughput > GP3_BASE_THROUGHPUT) {
      throw new Refused(
        'already-right-sized',
        `Needs its ${throughput} MiB/s, which the AWS provider would not repeat when it lowers the IOPS of a root volume`,
      );
    }

    const cost = gp3Cost(prices, size, now.iops, now.throughput);
    const newCost = gp3Cost(prices, size, iops, throughput);
    // Always the figure itself, also at the baseline: without the attribute the provider keeps what is in state.
    const changes: AttributeChange[] = [];
    if (lowersIops) changes.push({ attribute: 'iops', from: now.iops, to: iops });
    if (lowersThroughput) changes.push({ attribute: 'throughput', from: now.throughput, to: throughput });

    return {
      changes,
      monthlySavingUsd: monthlySaving(cost, newCost),
      evidence: [
        { label: 'IOPS', observed: `peak ${round(peak.iops)}`, limit: `${iops}, now ${now.iops}` },
        {
          label: 'Throughput',
          observed: `peak ${round(peak.throughput)} MiB/s`,
          limit: `${throughput} MiB/s, now ${now.throughput} MiB/s`,
        },
        { label: 'Monthly cost', observed: `$${cost.toFixed(2)}`, projected: `$${newCost.toFixed(2)}` },
      ],
      caveats: [LIST_PRICE_CAVEAT, BUSIEST_MINUTE_CAVEAT, MODIFICATION_CAVEAT],
      // A lowered figure keeps its headroom, so the load we saw stays clear of the guard.
      guards: [
        lowersIops ? guard('volume_peak_iops', 'above', iops * SATURATED_SHARE) : arrivalGuard('volume_peak_iops'),
        lowersThroughput
          ? guard('volume_peak_throughput_mibps', 'above', throughput * SATURATED_SHARE)
          : arrivalGuard('volume_peak_throughput_mibps'),
      ],
    };
  }
}

function provisioned(resource: ManagedResource, attribute: 'iops' | 'throughput', baseline: number): number {
  const value = resource.attributes[attribute];
  if (typeof value === 'number' && value >= baseline) return value;
  throw new Refused('unknown-type', `The ${attribute} of the gp3 volume is missing from state`);
}
