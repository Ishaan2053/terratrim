import type { Catalog, EbsPrices } from '../../core/ports.js';
import { Refused } from '../../core/refused.js';
import type { ManagedResource } from '../../core/types.js';
import { type CostRuleInput, NotApplicable } from '../cost-rule.js';
import { load, requireRegionalPrice, text } from './sizing.js';

/** What the rules that provision gp3 share. Limits: https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html */

export const GP3_BASE_IOPS = 3000;
export const GP3_BASE_THROUGHPUT = 125;
export const GP3_THROUGHPUT_PER_IOPS = 0.25;
/** Metrics average over a minute at best, so real peaks are higher than observed ones. */
const EBS_HEADROOM = 1.2;

export const BUSIEST_MINUTE_CAVEAT =
  'Observed peaks are averages over the busiest minute. Shorter bursts are covered only by the headroom.';
/** https://docs.aws.amazon.com/ebs/latest/userguide/ebs-modify-volume.html */
export const MODIFICATION_CAVEAT =
  'AWS modifies a volume at most four times in 24 hours, and only after the last modification has completed, so a revert may have to wait.';

/** Refuses volumes of another type, and those whose size or price we do not know. */
export function volumeOf(
  catalog: Catalog,
  resource: ManagedResource,
  wanted: string,
): { size: number; prices: EbsPrices } {
  const type = text(resource, 'type');
  if (type !== wanted) {
    throw new NotApplicable('already-right-sized', `Volume type is ${type ?? 'unknown'}, not ${wanted}`);
  }
  const size = resource.attributes['size'];
  if (typeof size !== 'number' || !(size > 0)) throw new Refused('unknown-type', 'Volume size is missing from state');
  requireRegionalPrice(resource);
  const prices = catalog.ebs(resource.region);
  if (!prices) throw new Refused('no-saving', `No EBS price for ${resource.region}`);
  return { size, prices };
}

/** `minute` is false where AWS does not publish the busiest minute, for example on instances that are not Nitro. */
export function observedPeaks(input: CostRuleInput): { minute: boolean; iops: number; throughput: number } {
  const minute = busiestMinute(input);
  return {
    minute: minute !== null,
    iops: Math.max(load(input, 'volume_iops').max, minute?.iops ?? 0),
    throughput: Math.max(load(input, 'volume_throughput_mibps').max, minute?.throughput ?? 0),
  };
}

function busiestMinute(input: CostRuleInput): { iops: number; throughput: number } | null {
  try {
    return { iops: load(input, 'volume_peak_iops').max, throughput: load(input, 'volume_peak_throughput_mibps').max };
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

/** Headroom beyond what the volume can deliver today would buy performance the workload never had. */
export function provision(peak: number, ceiling: number): number {
  return Math.ceil(Math.max(peak, Math.min(peak * EBS_HEADROOM, ceiling)));
}

export function gp3Cost(prices: EbsPrices, size: number, iops: number, throughput: number): number {
  return (
    size * prices.gp3GiBMonth +
    (iops - GP3_BASE_IOPS) * prices.gp3IopsMonth +
    (throughput - GP3_BASE_THROUGHPUT) * prices.gp3ThroughputMonth
  );
}
