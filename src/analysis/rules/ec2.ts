import type { Catalog, InstanceSpec } from '../../core/ports.js';
import { Refused } from '../../core/refused.js';
import type { Evidence, Guard, ManagedResource } from '../../core/types.js';
import { type CostRuleInput } from '../cost-rule.js';
import {
  gbps,
  guard,
  HOURS_PER_MONTH,
  load,
  monthlySaving,
  requireRegionalPrice,
  SATURATED_SHARE,
  text,
} from './sizing.js';

/** What every rule that changes `instance_type` has to check, whatever its reason for the change. */

/** Advertised bandwidth is a best case that depends on flow count and packet size. */
const MAX_NETWORK_SHARE = 0.7;
/** Used where AWS publishes no baseline. The smallest it does publish is 0.39 Gbps, not counting burstable types. */
const MAX_UNKNOWN_BASELINE_GBPS = 0.25;

export const INSTANCE_CAVEATS = {
  linux: 'Prices assume Linux.',
  networkAverages: 'Network peaks are averages over each period, so shorter bursts are higher.',
  restart: 'Changing the type stops and starts the instance. Its public IP changes unless it uses an Elastic IP.',
};

/** Refuses instances that are not billed at the on-demand price for shared tenancy, the only one we know. */
export function instanceSaving(catalog: Catalog, resource: ManagedResource, from: string, to: string): number {
  requireRegionalPrice(resource);
  const tenancy = text(resource, 'tenancy');
  if (tenancy !== null && tenancy !== 'default') {
    throw new Refused('no-saving', `No price for ${tenancy} tenancy`);
  }
  if (text(resource, 'instance_lifecycle') === 'spot') {
    throw new Refused('no-saving', 'Spot instances are not billed at the on-demand price');
  }
  return monthlySaving(
    catalog.ec2Hourly(resource.region, from),
    catalog.ec2Hourly(resource.region, to),
    HOURS_PER_MONTH,
  );
}

/** A check that failed all along would be blamed on the new size. */
export function statusGuard(input: CostRuleInput): Guard {
  if (load(input, 'status_check_failed').held > 0) {
    throw new Refused(
      'already-right-sized',
      'Status checks were already failing, so a watch could not tell what caused it',
    );
  }
  return guard('status_check_failed', 'above', 0);
}

export function networkHeadroom(
  input: CostRuleInput,
  current: InstanceSpec,
  target: InstanceSpec,
): { evidence: Evidence; caveats: string[]; guards: Guard[] } {
  const network = load(input, 'network_bytes_per_second');
  const peak = (network.max * 8) / 1e9;
  const busiestHour = (network.busiestHour * 8) / 1e9;
  const observed = `peak ${gbps(peak)}, busiest hour ${gbps(busiestHour)}`;
  const limit = target.networkGbps;
  if (limit === null) {
    return {
      evidence: { label: 'Network', observed },
      caveats: [`AWS publishes no network limit for ${target.type}, so network headroom was not checked.`],
      guards: [],
    };
  }
  const allowed = limit.value * MAX_NETWORK_SHARE;
  if (peak > allowed) {
    throw new Refused(
      'already-right-sized',
      `Peak network ${gbps(peak)} is above ${gbps(allowed)}, the safe share of ${target.type} bandwidth`,
    );
  }
  const sustainable = limit.burst ? sustainableGbps(current, target) : null;
  if (sustainable !== null && busiestHour > sustainable) {
    throw new Refused(
      'already-right-sized',
      `Network averages ${gbps(busiestHour)} in its busiest hour, above the ${gbps(sustainable)} that ${target.type} can safely sustain`,
    );
  }
  const baseline = target.networkBaselineGbps;
  const burst = `${target.type} offers "up to" ${gbps(limit.value)}. That is a burst figure; ${baseline === null ? 'sustained bandwidth is lower' : `it sustains ${gbps(baseline)}`}. The watch cannot see network throttling.`;
  const saturated = (limit.value * SATURATED_SHARE * 1e9) / 8;
  return {
    evidence: {
      label: 'Network',
      observed,
      limit: sustainable === null ? gbps(allowed) : `peak ${gbps(allowed)}, busiest hour ${gbps(sustainable)}`,
    },
    caveats: limit.burst ? [burst] : [],
    guards: [guard('network_bytes_per_second', 'above', saturated, false)],
  };
}

/**
 * "Up to" sizes earn credits for bursts of 5 to 60 minutes, then fall back to a baseline. Null if the target keeps at least the
 * baseline of today. https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-network-bandwidth.html
 */
function sustainableGbps(current: InstanceSpec, target: InstanceSpec): number | null {
  const [before, after] = [current.networkBaselineGbps, target.networkBaselineGbps];
  if (after === null) return MAX_UNKNOWN_BASELINE_GBPS;
  return before !== null && after >= before ? null : after * MAX_NETWORK_SHARE;
}
