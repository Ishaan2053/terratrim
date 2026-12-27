import { Inject, Injectable } from '@nestjs/common';
import { CATALOG, type Catalog } from '../../core/ports.js';
import type { AttributeChange, MetricName } from '../../core/types.js';
import { nestedBlock } from '../../terraform/root-volume.js';
import { type CostRule, CostRuleFor, type CostRuleInput, type Proposal, Refused } from '../cost-rule.js';
import { guard, LIST_PRICE_CAVEAT, load, monthlySaving, round, SATURATED_SHARE, text } from './sizing.js';

// Volume limits: https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html
const GP2_BURST_IOPS = 3000;
const GP2_MAX_IOPS = 16_000;
const GP2_SMALL_VOLUME_GIB = 170;
const GP2_SMALL_THROUGHPUT = 128;
const GP2_MAX_THROUGHPUT = 250;
const GP3_BASE_IOPS = 3000;
const GP3_BASE_THROUGHPUT = 125;
const GP3_MAX_IOPS = 80_000;
const GP3_MAX_THROUGHPUT = 2000;
const GP3_IOPS_PER_GIB = 500;
const GP3_THROUGHPUT_PER_IOPS = 0.25;
/** Metrics average over a period, so real peaks are higher than observed ones. */
const EBS_HEADROOM = 1.2;

@Injectable()
@CostRuleFor({ kind: 'ebs' })
export class Gp3MigrationRule implements CostRule {
  readonly metrics: readonly MetricName[] = ['volume_iops', 'volume_throughput_mibps'];

  constructor(@Inject(CATALOG) private readonly catalog: Catalog) {}

  evaluate(input: CostRuleInput): Proposal {
    const { resource } = input;
    const type = text(resource, 'type');
    if (type !== 'gp2') throw new Refused('already-right-sized', `Volume type is ${type ?? 'unknown'}, not gp2`);
    const size = resource.attributes['size'];
    if (typeof size !== 'number' || !(size > 0)) throw new Refused('unknown-type', 'Volume size is missing from state');
    if (text(resource, 'outpost_arn')) throw new Refused('no-saving', 'No price for volumes on Outposts');
    const prices = this.catalog.ebs(resource.region);
    if (!prices) throw new Refused('no-saving', `No EBS price for ${resource.region}`);

    const peakIops = load(input, 'volume_iops').max;
    const peakThroughput = load(input, 'volume_throughput_mibps').max;
    const gp2Iops = Math.min(GP2_MAX_IOPS, Math.max(100, 3 * size));
    const gp2Throughput = size <= GP2_SMALL_VOLUME_GIB ? GP2_SMALL_THROUGHPUT : GP2_MAX_THROUGHPUT;

    const throughput = Math.max(GP3_BASE_THROUGHPUT, provision(peakThroughput, gp2Throughput));
    const iops = Math.max(
      GP3_BASE_IOPS,
      provision(peakIops, Math.max(gp2Iops, GP2_BURST_IOPS)),
      Math.ceil(throughput / GP3_THROUGHPUT_PER_IOPS),
    );
    const maxIops = Math.min(GP3_MAX_IOPS, Math.max(GP3_BASE_IOPS, size * GP3_IOPS_PER_GIB));
    if (iops > maxIops || throughput > GP3_MAX_THROUGHPUT) {
      throw new Refused(
        'already-right-sized',
        `gp3 cannot provide ${iops} IOPS and ${throughput} MiB/s at ${size} GiB`,
      );
    }

    // For a root volume the provider sends only what differs from state. If state holds this figure already, it stays silent
    // and AWS falls back to 3000: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyVolume.html
    if (nestedBlock(resource) !== null && iops > GP3_BASE_IOPS && iops === resource.attributes['iops']) {
      throw new Refused(
        'already-right-sized',
        `Needs ${iops} IOPS, the same as now, and the AWS provider would not ask for them when the type changes`,
      );
    }

    const gp2Cost = size * prices.gp2GiBMonth;
    const gp3Cost =
      size * prices.gp3GiBMonth +
      (iops - GP3_BASE_IOPS) * prices.gp3IopsMonth +
      (throughput - GP3_BASE_THROUGHPUT) * prices.gp3ThroughputMonth;

    const changes: AttributeChange[] = [{ attribute: 'type', from: 'gp2', to: 'gp3' }];
    const caveats = [
      LIST_PRICE_CAVEAT,
      'Observed peaks are averages over each period. Shorter bursts are covered only by the headroom.',
      'AWS limits how soon a volume can be modified again, so a revert may have to wait.',
    ];
    // Always written, even at the gp3 baseline. aws_ebs_volume.iops is optional and computed, and the provider sends the
    // value from state when the type changes. That is the gp2 figure, which gp3 may reject or charge extra for:
    // https://github.com/hashicorp/terraform-provider-aws/blob/main/internal/service/ec2/ebs_volume.go
    changes.push({ attribute: 'iops', from: null, to: iops });
    if (throughput > GP3_BASE_THROUGHPUT) changes.push({ attribute: 'throughput', from: null, to: throughput });

    return {
      changes,
      monthlySavingUsd: monthlySaving(gp2Cost, gp3Cost),
      evidence: [
        { label: 'IOPS', observed: `peak ${round(peakIops)}`, limit: `${iops} on gp3` },
        { label: 'Throughput', observed: `peak ${round(peakThroughput)} MiB/s`, limit: `${throughput} MiB/s on gp3` },
        {
          label: 'Monthly cost',
          observed: `$${gp2Cost.toFixed(2)}`,
          projected: `$${gp3Cost.toFixed(2)}`,
        },
      ],
      caveats,
      guards: [
        guard('volume_iops', 'above', Math.max(peakIops, iops * SATURATED_SHARE)),
        guard('volume_throughput_mibps', 'above', Math.max(peakThroughput, throughput * SATURATED_SHARE)),
      ],
    };
  }
}

/** Headroom beyond what gp2 itself can deliver would buy performance the workload never had. */
function provision(peak: number, gp2Ceiling: number): number {
  return Math.ceil(Math.max(peak, Math.min(peak * EBS_HEADROOM, gp2Ceiling)));
}
