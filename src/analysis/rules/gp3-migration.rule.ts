import { Inject, Injectable } from '@nestjs/common';
import { CATALOG, type Catalog } from '../../core/ports.js';
import { Refused } from '../../core/refused.js';
import type { AttributeChange, MetricName } from '../../core/types.js';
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

// Volume limits: https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html
const GP2_BURST_IOPS = 3000;
const GP2_MAX_IOPS = 16_000;
const GP2_SMALL_VOLUME_GIB = 170;
const GP2_SMALL_THROUGHPUT = 128;
const GP2_MAX_THROUGHPUT = 250;
const GP3_MAX_IOPS = 80_000;
const GP3_MAX_THROUGHPUT = 2000;
const GP3_IOPS_PER_GIB = 500;

@Injectable()
@CostRuleFor({ kind: 'ebs' })
export class Gp3MigrationRule implements CostRule {
  readonly metrics: readonly MetricName[] = [
    'volume_iops',
    'volume_throughput_mibps',
    'volume_peak_iops',
    'volume_peak_throughput_mibps',
  ];

  constructor(@Inject(CATALOG) private readonly catalog: Catalog) {}

  evaluate(input: CostRuleInput): Proposal {
    const { resource } = input;
    const { size, prices } = volumeOf(this.catalog, resource, 'gp2');
    const { minute, iops: peakIops, throughput: peakThroughput } = observedPeaks(input);
    const gp2Iops = Math.max(GP2_BURST_IOPS, Math.min(GP2_MAX_IOPS, 3 * size));
    const gp2Throughput = size <= GP2_SMALL_VOLUME_GIB ? GP2_SMALL_THROUGHPUT : GP2_MAX_THROUGHPUT;

    const throughput = Math.max(GP3_BASE_THROUGHPUT, provision(peakThroughput, gp2Throughput));
    const iops = Math.max(
      GP3_BASE_IOPS,
      provision(peakIops, gp2Iops),
      // An average hides short bursts, so without the busiest minute the volume keeps all that gp2 could do.
      minute ? 0 : gp2Iops,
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
    const newCost = gp3Cost(prices, size, iops, throughput);

    const changes: AttributeChange[] = [{ attribute: 'type', from: 'gp2', to: 'gp3' }];
    const caveats = [
      LIST_PRICE_CAVEAT,
      minute
        ? BUSIEST_MINUTE_CAVEAT
        : 'AWS publishes no figures per minute for this volume, so observed peaks are averages over each period. The IOPS of gp2 are kept, but short throttling of throughput would go unnoticed, before and after the change.',
      MODIFICATION_CAVEAT,
    ];
    // Always written, even at the gp3 baseline. aws_ebs_volume.iops is optional and computed, and the provider sends the
    // value from state when the type changes. That is the gp2 figure, which gp3 may reject or charge extra for:
    // https://github.com/hashicorp/terraform-provider-aws/blob/main/internal/service/ec2/ebs_volume.go
    changes.push({ attribute: 'iops', from: null, to: iops });
    // Written as well, because AWS may otherwise provision, and bill, the 250 MiB/s that gp2 had. The guide says so and the API
    // reference says 125: https://docs.aws.amazon.com/ebs/latest/userguide/ebs-modify-volume.html
    changes.push({ attribute: 'throughput', from: null, to: throughput });

    return {
      changes,
      monthlySavingUsd: monthlySaving(gp2Cost, newCost),
      evidence: [
        { label: 'IOPS', observed: `peak ${round(peakIops)}`, limit: `${iops} on gp3` },
        { label: 'Throughput', observed: `peak ${round(peakThroughput)} MiB/s`, limit: `${throughput} MiB/s on gp3` },
        {
          label: 'Monthly cost',
          observed: `$${gp2Cost.toFixed(2)}`,
          projected: `$${newCost.toFixed(2)}`,
        },
      ],
      caveats,
      // Reaching the limit of gp3 is harm only where gp2 could have gone further.
      guards: [
        iops >= gp2Iops
          ? arrivalGuard('volume_iops')
          : guard('volume_peak_iops', 'above', Math.max(peakIops, iops * SATURATED_SHARE)),
        throughput >= gp2Throughput
          ? arrivalGuard('volume_throughput_mibps')
          : guard(
              minute ? 'volume_peak_throughput_mibps' : 'volume_throughput_mibps',
              'above',
              Math.max(peakThroughput, throughput * SATURATED_SHARE),
            ),
      ],
    };
  }
}
