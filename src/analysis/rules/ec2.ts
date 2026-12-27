import type { Catalog, InstanceSpec } from '../../core/ports.js';
import type { Evidence, Guard, ManagedResource } from '../../core/types.js';
import { type CostRuleInput, Refused } from '../cost-rule.js';
import { gbps, guard, HOURS_PER_MONTH, load, monthlySaving, SATURATED_SHARE, text } from './sizing.js';

/** What every rule that changes `instance_type` has to check, whatever its reason for the change. */

/** Advertised bandwidth is a best case that depends on flow count and packet size. */
const MAX_NETWORK_SHARE = 0.7;

export const INSTANCE_CAVEATS = {
  linux: 'Prices assume Linux.',
  networkAverages: 'Network peaks are averages over each period, so shorter bursts are higher.',
  restart: 'Changing the type stops and starts the instance. Its public IP changes unless it uses an Elastic IP.',
};

/** Refuses instances that are not billed at the on-demand price for shared tenancy, the only one we know. */
export function instanceSaving(catalog: Catalog, resource: ManagedResource, from: string, to: string): number {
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

export function networkHeadroom(
  input: CostRuleInput,
  target: InstanceSpec,
): { evidence: Evidence; caveats: string[]; guards: Guard[] } {
  const peak = (load(input, 'network_bytes_per_second').max * 8) / 1e9;
  const observed = `peak ${gbps(peak)}`;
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
  const burst = `${target.type} offers "up to" ${gbps(limit.value)}. That is a burst figure; sustained bandwidth is lower.`;
  const saturated = (limit.value * SATURATED_SHARE * 1e9) / 8;
  return {
    evidence: { label: 'Network', observed, limit: gbps(allowed) },
    caveats: limit.burst ? [burst] : [],
    guards: [guard('network_bytes_per_second', 'above', saturated, false)],
  };
}
