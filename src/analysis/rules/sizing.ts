import type { Catalog, InstanceSpec } from '../../core/ports.js';
import { Refused } from '../../core/refused.js';
import { DAY_MS } from '../../core/time.js';
import type { Evidence, Guard, ManagedResource, MetricName } from '../../core/types.js';
import { type CostRuleInput } from '../cost-rule.js';

/** Arithmetic that several rules share. Plain functions: nothing here needs injecting. */

export const GIB = 1024 ** 3;
/** The month length AWS uses in its own estimates. */
export const HOURS_PER_MONTH = 730;

/** Two weeks shows weekly cycles twice, so one odd weekend cannot decide. */
const MIN_HISTORY_DAYS = 14;
/** Some gaps are normal. More could hide the busy hours. */
const MIN_COVERAGE = 0.9;
/** Ignores the worst 1% of periods, so a deploy or reboot does not define sustained load. */
const SUSTAINED_PERCENTILE = 0.99;

/** Queueing delay climbs steeply above roughly 70% busy. */
const MAX_SUSTAINED_CPU = 70;
/** Even the single worst period must not saturate the smaller instance. */
const MAX_PEAK_CPU = 90;
/** Three in a row filters out single spikes. */
const SUSTAINED_POINTS = 3;
/** Growth allowed over the projected peak before we blame the change. */
const GUARD_SLACK = 1.1;
/** A wrong projection on a half-idle resource harms nobody, so do not revert for it. */
const MIN_GUARD_PERCENT = 50;
const MAX_GUARD_PERCENT = 95;

/** This close to a hard limit, demand is probably being throttled. */
export const SATURATED_SHARE = 0.95;

export const LIST_PRICE_CAVEAT =
  'The saving uses on-demand list prices. Reserved Instances, Savings Plans or negotiated discounts change it.';

export function smallerInstance(
  catalog: Catalog,
  kind: 'ec2' | 'rds',
  type: string | null,
): { type: string; current: InstanceSpec; target: InstanceSpec } {
  if (type === null) throw new Refused('unknown-type', 'The instance type is missing from state');
  const lookup = (name: string) => (kind === 'ec2' ? catalog.ec2(name) : catalog.rds(name));
  const current = lookup(type);
  if (!current) throw new Refused('unknown-type', `${type} is not in the catalog`);
  if (current.burstable)
    throw new Refused('burstable', `${type} is burstable: AWS does not guarantee its full CPU all the time`);
  if (current.localStorage) throw new Refused('local-storage', `${type} has local disks, which a resize would change`);
  const next = catalog.nextSmaller(kind, type);
  if (next === null) {
    throw new Refused(
      'already-right-sized',
      `${type} has no smaller size we can suggest: it is the smallest, metal or accelerated`,
    );
  }
  const target = lookup(next);
  if (!target) throw new Refused('unknown-type', `${next} is not in the catalog`);
  return { type, current, target: { ...target, type: next } };
}

/** We know the prices of the region itself. Outposts, Local Zones and Wavelength Zones have their own. */
export function requireRegionalPrice(resource: ManagedResource): void {
  if (text(resource, 'outpost_arn')) throw new Refused('no-saving', 'No price for Outposts');
  const zone = text(resource, 'availability_zone');
  if (zone !== null && !(zone.startsWith(resource.region) && /^[a-z]$/.test(zone.slice(resource.region.length)))) {
    throw new Refused('no-saving', `No price for the zone ${zone}`);
  }
}

export function monthlySaving(before: number | null, after: number | null, units = 1): number {
  if (before === null || after === null) throw new Refused('no-saving', 'No price for the current or the smaller size');
  const saving = Math.round((before - after) * units * 100) / 100;
  if (!(saving > 0)) throw new Refused('no-saving', 'The change would not lower the monthly cost');
  return saving;
}

export interface Load {
  min: number;
  max: number;
  sustained: number;
  /** Highest level held for SUSTAINED_POINTS in a row. */
  held: number;
  /** Highest average over an hour. */
  busiestHour: number;
}

export function load({ series, range, gapsAllowed }: CostRuleInput, metric: MetricName): Load {
  if (range.to - range.from < MIN_HISTORY_DAYS * DAY_MS) {
    const days = Math.floor((range.to - range.from) / DAY_MS);
    throw new Refused(
      'insufficient-data',
      `Needs ${MIN_HISTORY_DAYS} days of history at its current size and performance, and can be sure of only ${days}`,
    );
  }
  const found = series.find((s) => s.metric === metric);
  if (!found) throw new Refused('insufficient-data', `No ${metric} data`);
  const values = found.points
    .filter((p) => p.t >= range.from && p.t < range.to && Number.isFinite(p.v))
    .map((p) => p.v);
  const expected = (range.to - range.from) / (found.periodSeconds * 1000);
  const coverage = values.length / expected;
  if (values.length === 0 || !(gapsAllowed || coverage >= MIN_COVERAGE)) {
    throw new Refused(
      'insufficient-data',
      `${metric} covers ${Math.floor(coverage * 100)}% of the period, needs ${MIN_COVERAGE * 100}%`,
    );
  }
  // Typed arrays sort by number without a callback. This and the loops below run for thousands of points per metric.
  const sorted = Float64Array.from(values).sort();
  const perHour = Math.max(1, Math.round(3600 / found.periodSeconds));
  let held = sorted[0]!;
  let busiestHour = sorted[0]!;
  for (let i = 0; i + SUSTAINED_POINTS <= values.length; i++) {
    let lowest = values[i]!;
    for (let j = i + 1; j < i + SUSTAINED_POINTS; j++) lowest = Math.min(lowest, values[j]!);
    held = Math.max(held, lowest);
  }
  for (let i = 0; i + perHour <= values.length; i++) {
    let sum = 0;
    for (let j = i; j < i + perHour; j++) sum += values[j]!;
    busiestHour = Math.max(busiestHour, sum / perHour);
  }
  return {
    min: sorted[0]!,
    max: sorted.at(-1)!,
    sustained: sorted[Math.ceil(sorted.length * SUSTAINED_PERCENTILE) - 1]!,
    held,
    busiestHour,
  };
}

export function projectCpu(input: CostRuleInput, current: InstanceSpec, target: InstanceSpec) {
  const ratio = current.vcpu / target.vcpu;
  return projectPercent('CPU', load(input, 'cpu_percent'), ratio, MAX_SUSTAINED_CPU, MAX_PEAK_CPU);
}

export function projectPercent(
  label: string,
  observed: Load,
  ratio: number,
  maxSustained: number,
  maxPeak: number,
): { peak: number; evidence: Evidence } {
  const sustained = observed.sustained * ratio;
  const peak = observed.max * ratio;
  if (sustained > maxSustained || peak > maxPeak) {
    throw new Refused(
      'already-right-sized',
      `${label} would reach p99 ${percent(sustained)} and peak ${percent(peak)}; the limits are ${maxSustained}% and ${maxPeak}%`,
    );
  }
  return {
    peak,
    evidence: {
      label,
      observed: `p99 ${percent(observed.sustained)}, peak ${percent(observed.max)}`,
      projected: `p99 ${percent(sustained)}, peak ${percent(peak)}`,
      limit: `p99 ${maxSustained}%, peak ${maxPeak}%`,
    },
  };
}

export function guard(metric: MetricName, breachWhen: Guard['breachWhen'], threshold: number, required = true): Guard {
  return { metric, breachWhen, threshold, sustainedPoints: SUSTAINED_POINTS, required };
}

/** Never trips. It is for a metric that cannot show harm, but whose absence means that nobody knows how the resource is. */
export function arrivalGuard(metric: MetricName): Guard {
  return guard(metric, 'below', 0);
}

/** Always above the projected peak, so the workload we already saw cannot trip it. */
export function percentGuard(metric: MetricName, projectedPeak: number): Guard {
  const threshold = Math.min(MAX_GUARD_PERCENT, Math.max(MIN_GUARD_PERCENT, projectedPeak * GUARD_SLACK));
  return guard(metric, 'above', threshold);
}

export function text(resource: ManagedResource, attribute: string): string | null {
  const value = resource.attributes[attribute];
  return typeof value === 'string' && value !== '' ? value : null;
}

export const round = (value: number): string => String(Math.round(value * 10) / 10);
export const percent = (value: number): string => `${round(value)}%`;
export const gib = (bytes: number): string => `${round(bytes / GIB)} GiB`;
export const gbps = (value: number): string => `${Number(value.toPrecision(3))} Gbps`;
export const milliseconds = (seconds: number): string => `${round(seconds * 1000)} ms`;
