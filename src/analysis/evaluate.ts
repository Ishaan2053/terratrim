import type { Catalog, InstanceSpec } from '../core/ports.js';
import type {
  AttributeChange,
  Evidence,
  Guard,
  ManagedResource,
  MetricName,
  RefusalCode,
  ResourceKind,
  RuleResult,
  Series,
  TimeRange,
} from '../core/types.js';

export const METRICS: Record<ResourceKind, MetricName[]> = {
  ec2: ['cpu_percent', 'memory_used_percent', 'network_bytes_per_second', 'status_check_failed'],
  rds: ['cpu_percent', 'freeable_memory_bytes', 'db_connections', 'read_latency_seconds', 'write_latency_seconds'],
  ebs: ['volume_iops', 'volume_throughput_mibps'],
};

export interface EvaluateInput {
  resource: ManagedResource;
  tags: Record<string, string>;
  series: Series[];
  range: TimeRange;
  catalog: Catalog;
}

const DAY_MS = 86_400_000;
const GIB = 1024 ** 3;
/** The month length AWS uses in its own estimates. */
const HOURS_PER_MONTH = 730;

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
/** Leaves room for page cache and allocation spikes. Running out of memory kills processes; it does not just slow them. */
const MAX_SUSTAINED_MEMORY = 80;
const MAX_PEAK_MEMORY = 90;
/** Advertised bandwidth is a best case that depends on flow count and packet size. */
const MAX_NETWORK_SHARE = 0.7;
/** RDS needs free memory for backups, maintenance and connection bursts. */
const FREE_MEMORY_MARGIN = 0.1;
const MAX_CONNECTION_SHARE = 0.8;

/** Three in a row filters out single spikes. */
const SUSTAINED_POINTS = 3;
/** Growth allowed over the projected peak before we blame the change. */
const GUARD_SLACK = 1.1;
/** A wrong projection on a half-idle resource harms nobody, so do not revert for it. */
const MIN_GUARD_PERCENT = 50;
const MAX_GUARD_PERCENT = 95;
const LATENCY_GROWTH = 2;
/** EBS promises single-digit milliseconds, so anything below this is normal for the disk. */
const MIN_LATENCY_GUARD_SECONDS = 0.01;
/** This close to a hard limit, demand is probably being throttled. */
const SATURATED_SHARE = 0.95;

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

/**
 * Default max_connections: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Limits.html
 * MariaDB uses the 10.5+ formula, which is also the stricter one for older versions.
 */
const CONNECTION_DEFAULTS: Record<string, { bytesPerConnection: number; cap: number }> = {
  postgres: { bytesPerConnection: 9_531_392, cap: 5000 },
  mysql: { bytesPerConnection: 12_582_880, cap: 16_000 },
  mariadb: { bytesPerConnection: 25_165_760, cap: 12_000 },
};
/** RDS keeps some memory for itself. The same page shows 8 GiB giving about 630 connections instead of 683. */
const DB_USABLE_MEMORY = 0.9;

const LIST_PRICE_CAVEAT =
  'The saving uses on-demand list prices. Reserved Instances, Savings Plans or negotiated discounts change it.';

class Refused extends Error {
  constructor(
    readonly code: RefusalCode,
    readonly detail: string,
  ) {
    super(detail);
  }
}

interface Proposal {
  changes: AttributeChange[];
  monthlySavingUsd: number;
  evidence: Evidence[];
  caveats: string[];
  guards: Guard[];
}

const RULES: Record<ResourceKind, (input: EvaluateInput) => Proposal> = {
  ec2: evaluateEc2,
  rds: evaluateRds,
  ebs: evaluateEbs,
};

export function evaluate(input: EvaluateInput): RuleResult {
  const { resource, tags } = input;
  try {
    if (tags['terratrim:ignore'] === 'true') throw new Refused('already-right-sized', 'opted out by tag');
    const group = tags['aws:autoscaling:groupName'];
    if (group !== undefined) throw new Refused('autoscaled', `Managed by Auto Scaling group ${group}`);
    return { ok: true, recommendation: { resource, ...RULES[resource.kind](input) } };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { ok: false, refusal: { address: resource.address, code: error.code, detail: error.detail } };
  }
}

function evaluateEc2(input: EvaluateInput): Proposal {
  const { resource, catalog } = input;
  const { type, current, target } = smallerInstance(input, 'ec2', text(resource, 'instance_type'));

  const tenancy = text(resource, 'tenancy');
  if (tenancy !== null && tenancy !== 'default') {
    throw new Refused('no-saving', `No price for ${tenancy} tenancy`);
  }
  if (text(resource, 'instance_lifecycle') === 'spot') {
    throw new Refused('no-saving', 'Spot instances are not billed at the on-demand price');
  }
  const saving = monthlySaving(
    catalog.ec2Hourly(resource.region, type),
    catalog.ec2Hourly(resource.region, target.type),
    HOURS_PER_MONTH,
  );

  const cpu = projectCpu(input, current, target);
  if (!input.series.some((s) => s.metric === 'memory_used_percent' && s.points.length > 0)) {
    throw new Refused(
      'missing-memory-metric',
      'No memory metric. Install the CloudWatch agent: CPU alone cannot justify a smaller instance',
    );
  }
  const memory = projectPercent(
    'Memory',
    load(input, 'memory_used_percent'),
    current.memoryGiB / target.memoryGiB,
    MAX_SUSTAINED_MEMORY,
    MAX_PEAK_MEMORY,
  );
  const guards: Guard[] = [
    percentGuard('cpu_percent', cpu.peak),
    percentGuard('memory_used_percent', memory.peak),
    guard('status_check_failed', 'above', 0),
  ];
  const evidence = [cpu.evidence, memory.evidence];
  const caveats = [
    LIST_PRICE_CAVEAT,
    'Prices assume Linux.',
    'Network peaks are averages over each period, so shorter bursts are higher.',
    'Changing the type stops and starts the instance. Its public IP changes unless it uses an Elastic IP.',
    `EBS bandwidth and network interface limits of ${target.type} were not checked.`,
  ];

  const network = load(input, 'network_bytes_per_second');
  const peakGbps = (network.max * 8) / 1e9;
  const limit = target.networkGbps;
  if (limit === null) {
    evidence.push({ label: 'Network', observed: `peak ${gbps(peakGbps)}` });
    caveats.push(`AWS publishes no network limit for ${target.type}, so network headroom was not checked.`);
  } else {
    const allowed = limit.value * MAX_NETWORK_SHARE;
    if (peakGbps > allowed) {
      throw new Refused(
        'already-right-sized',
        `Peak network ${gbps(peakGbps)} is above ${gbps(allowed)}, the safe share of ${target.type} bandwidth`,
      );
    }
    evidence.push({ label: 'Network', observed: `peak ${gbps(peakGbps)}`, limit: gbps(allowed) });
    if (limit.burst) {
      caveats.push(
        `${target.type} offers "up to" ${gbps(limit.value)}. That is a burst figure; sustained bandwidth is lower.`,
      );
    }
    const saturated = (limit.value * SATURATED_SHARE * 1e9) / 8;
    guards.push(guard('network_bytes_per_second', 'above', saturated, false));
  }

  return {
    changes: [{ attribute: 'instance_type', from: type, to: target.type }],
    monthlySavingUsd: saving,
    evidence,
    caveats,
    guards,
  };
}

function evaluateRds(input: EvaluateInput): Proposal {
  const { resource, catalog } = input;
  const engine = text(resource, 'engine') ?? 'unknown';
  const connectionDefault = Object.hasOwn(CONNECTION_DEFAULTS, engine) ? CONNECTION_DEFAULTS[engine] : undefined;
  if (!connectionDefault) {
    throw new Refused('unsupported-engine', `Engine ${engine} is not supported, only mysql, postgres and mariadb`);
  }
  const { type, current, target } = smallerInstance(input, 'rds', text(resource, 'instance_class'));
  const multiAz = resource.attributes['multi_az'] === true;
  const saving = monthlySaving(
    catalog.rdsHourly(resource.region, type, engine, multiAz),
    catalog.rdsHourly(resource.region, target.type, engine, multiAz),
    HOURS_PER_MONTH,
  );

  const cpu = projectCpu(input, current, target);

  const targetBytes = target.memoryGiB * GIB;
  const removed = current.memoryGiB * GIB - targetBytes;
  const margin = targetBytes * FREE_MEMORY_MARGIN;
  const free = load(input, 'freeable_memory_bytes').min;
  if (free <= removed + margin) {
    throw new Refused(
      'already-right-sized',
      `Lowest freeable memory ${gib(free)} does not cover the ${gib(removed)} being removed plus ${gib(margin)} margin`,
    );
  }

  const connections = load(input, 'db_connections').max;
  const maxConnections = Math.floor(
    Math.min((targetBytes * DB_USABLE_MEMORY) / connectionDefault.bytesPerConnection, connectionDefault.cap),
  );
  const allowedConnections = Math.floor(maxConnections * MAX_CONNECTION_SHARE);
  if (connections > allowedConnections) {
    throw new Refused(
      'already-right-sized',
      `Peak of ${round(connections)} connections is above ${allowedConnections}, the safe share of the default limit on ${target.type}`,
    );
  }

  const read = load(input, 'read_latency_seconds');
  const write = load(input, 'write_latency_seconds');
  const guards: Guard[] = [
    percentGuard('cpu_percent', cpu.peak),
    guard('freeable_memory_bytes', 'below', Math.min((free - removed) / 2, margin)),
    latencyGuard('read_latency_seconds', read),
    latencyGuard('write_latency_seconds', write),
  ];
  // A custom parameter group can raise the limit, and then passing the default is harmless.
  if (text(resource, 'parameter_group_name')?.startsWith('default.')) {
    guards.push(guard('db_connections', 'above', maxConnections * SATURATED_SHARE, false));
  }

  const caveats = [
    LIST_PRICE_CAVEAT,
    multiAz
      ? 'Changing the class causes a short outage while the database fails over.'
      : 'Changing the class takes the database offline for several minutes.',
    resource.attributes['apply_immediately'] === true
      ? 'apply_immediately is true, so the outage starts as soon as this is applied.'
      : 'Without apply_immediately = true, the change waits for the next maintenance window.',
    `Default max_connections scales with memory and drops to about ${maxConnections}. Buffer sizes shrink too. Check any custom parameter group.`,
    `Storage bandwidth limits of ${target.type} were not checked.`,
  ];
  if (text(resource, 'replicate_source_db')) {
    caveats.push('This is a read replica. A smaller replica can fall behind its source.');
  }

  return {
    changes: [{ attribute: 'instance_class', from: type, to: target.type }],
    monthlySavingUsd: saving,
    evidence: [
      cpu.evidence,
      {
        label: 'Freeable memory',
        observed: `lowest ${gib(free)}`,
        projected: `lowest ${gib(free - removed)}`,
        limit: `at least ${gib(margin)}`,
      },
      {
        label: 'Connections',
        observed: `peak ${round(connections)}`,
        limit: `${allowedConnections} (default maximum about ${maxConnections})`,
      },
      { label: 'Read latency', observed: `p99 ${milliseconds(read.sustained)}` },
      { label: 'Write latency', observed: `p99 ${milliseconds(write.sustained)}` },
    ],
    caveats,
    guards,
  };
}

function evaluateEbs(input: EvaluateInput): Proposal {
  const { resource, catalog } = input;
  const type = text(resource, 'type');
  if (type !== 'gp2') throw new Refused('already-right-sized', `Volume type is ${type ?? 'unknown'}, not gp2`);
  const size = resource.attributes['size'];
  if (typeof size !== 'number' || !(size > 0)) throw new Refused('unknown-type', 'Volume size is missing from state');
  if (text(resource, 'outpost_arn')) throw new Refused('no-saving', 'No price for volumes on Outposts');
  const prices = catalog.ebs(resource.region);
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
    throw new Refused('already-right-sized', `gp3 cannot provide ${iops} IOPS and ${throughput} MiB/s at ${size} GiB`);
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

/** Headroom beyond what gp2 itself can deliver would buy performance the workload never had. */
function provision(peak: number, gp2Ceiling: number): number {
  return Math.ceil(Math.max(peak, Math.min(peak * EBS_HEADROOM, gp2Ceiling)));
}

function smallerInstance(
  { catalog }: EvaluateInput,
  kind: 'ec2' | 'rds',
  type: string | null,
): { type: string; current: InstanceSpec; target: InstanceSpec } {
  if (type === null) throw new Refused('unknown-type', 'The instance type is missing from state');
  const lookup = (name: string) => (kind === 'ec2' ? catalog.ec2(name) : catalog.rds(name));
  const current = lookup(type);
  if (!current) throw new Refused('unknown-type', `${type} is not in the catalog`);
  if (current.burstable) throw new Refused('burstable', `${type} is burstable, so its CPU use depends on credits`);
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

function monthlySaving(before: number | null, after: number | null, units = 1): number {
  if (before === null || after === null) throw new Refused('no-saving', 'No price for the current or the smaller size');
  const saving = Math.round((before - after) * units * 100) / 100;
  if (!(saving > 0)) throw new Refused('no-saving', 'The change would not lower the monthly cost');
  return saving;
}

interface Load {
  min: number;
  max: number;
  sustained: number;
  /** Highest level held for SUSTAINED_POINTS in a row. */
  held: number;
}

function load({ series, range }: EvaluateInput, metric: MetricName): Load {
  if (range.to - range.from < MIN_HISTORY_DAYS * DAY_MS) {
    throw new Refused('insufficient-data', `Needs at least ${MIN_HISTORY_DAYS} days of history`);
  }
  const found = series.find((s) => s.metric === metric);
  if (!found) throw new Refused('insufficient-data', `No ${metric} data`);
  const values = found.points
    .filter((p) => p.t >= range.from && p.t < range.to && Number.isFinite(p.v))
    .map((p) => p.v);
  const expected = (range.to - range.from) / (found.periodSeconds * 1000);
  const coverage = values.length / expected;
  if (values.length === 0 || !(coverage >= MIN_COVERAGE)) {
    throw new Refused(
      'insufficient-data',
      `${metric} covers ${Math.floor(coverage * 100)}% of the period, needs ${MIN_COVERAGE * 100}%`,
    );
  }
  const sorted = values.toSorted((a, b) => a - b);
  let held = sorted[0]!;
  for (let i = 0; i + SUSTAINED_POINTS <= values.length; i++) {
    held = Math.max(held, Math.min(...values.slice(i, i + SUSTAINED_POINTS)));
  }
  return {
    min: sorted[0]!,
    max: sorted.at(-1)!,
    sustained: sorted[Math.ceil(sorted.length * SUSTAINED_PERCENTILE) - 1]!,
    held,
  };
}

function projectCpu(input: EvaluateInput, current: InstanceSpec, target: InstanceSpec) {
  const ratio = current.vcpu / target.vcpu;
  return projectPercent('CPU', load(input, 'cpu_percent'), ratio, MAX_SUSTAINED_CPU, MAX_PEAK_CPU);
}

function projectPercent(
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

function guard(metric: MetricName, breachWhen: Guard['breachWhen'], threshold: number, required = true): Guard {
  return { metric, breachWhen, threshold, sustainedPoints: SUSTAINED_POINTS, required };
}

/** Always above the projected peak, so the workload we already saw cannot trip it. */
function percentGuard(metric: MetricName, projectedPeak: number): Guard {
  const threshold = Math.min(MAX_GUARD_PERCENT, Math.max(MIN_GUARD_PERCENT, projectedPeak * GUARD_SLACK));
  return guard(metric, 'above', threshold);
}

/** Uses the level held for several points, because one slow outlier in the baseline would make the guard useless. */
function latencyGuard(metric: MetricName, baseline: Load): Guard {
  const normal = Math.max(baseline.sustained, baseline.held);
  return guard(metric, 'above', Math.max(MIN_LATENCY_GUARD_SECONDS, normal * LATENCY_GROWTH));
}

function text(resource: ManagedResource, attribute: string): string | null {
  const value = resource.attributes[attribute];
  return typeof value === 'string' && value !== '' ? value : null;
}

const round = (value: number): string => String(Math.round(value * 10) / 10);
const percent = (value: number): string => `${round(value)}%`;
const gib = (bytes: number): string => `${round(bytes / GIB)} GiB`;
const gbps = (value: number): string => `${Number(value.toPrecision(3))} Gbps`;
const milliseconds = (seconds: number): string => `${round(seconds * 1000)} ms`;
