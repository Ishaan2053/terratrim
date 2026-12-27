import { Inject, Injectable } from '@nestjs/common';
import { CATALOG, type Catalog } from '../../core/ports.js';
import { Refused } from '../../core/refused.js';
import type { Guard, MetricName } from '../../core/types.js';
import { type CostRule, CostRuleFor, type CostRuleInput, type Proposal } from '../cost-rule.js';
import {
  GIB,
  gib,
  guard,
  HOURS_PER_MONTH,
  LIST_PRICE_CAVEAT,
  type Load,
  load,
  milliseconds,
  monthlySaving,
  percentGuard,
  projectCpu,
  requireRegionalPrice,
  round,
  SATURATED_SHARE,
  smallerInstance,
  text,
} from './sizing.js';

/** RDS needs free memory for backups, maintenance and connection bursts. */
const FREE_MEMORY_MARGIN = 0.1;
const MAX_CONNECTION_SHARE = 0.8;
const LATENCY_GROWTH = 2;
/** EBS promises single-digit milliseconds, so anything below this is normal for the disk. */
const MIN_LATENCY_GUARD_SECONDS = 0.01;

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

@Injectable()
@CostRuleFor({ kind: 'rds' })
export class RdsRightsizingRule implements CostRule {
  readonly metrics: readonly MetricName[] = [
    'cpu_percent',
    'freeable_memory_bytes',
    'db_connections',
    'read_latency_seconds',
    'write_latency_seconds',
  ];

  constructor(@Inject(CATALOG) private readonly catalog: Catalog) {}

  evaluate(input: CostRuleInput): Proposal {
    const { resource } = input;
    const engine = text(resource, 'engine') ?? 'unknown';
    const connectionDefault = Object.hasOwn(CONNECTION_DEFAULTS, engine) ? CONNECTION_DEFAULTS[engine] : undefined;
    if (!connectionDefault) {
      throw new Refused('unsupported-engine', `Engine ${engine} is not supported, only mysql, postgres and mariadb`);
    }
    const { type, current, target } = smallerInstance(this.catalog, 'rds', text(resource, 'instance_class'));
    requireRegionalPrice(resource);
    const multiAz = resource.attributes['multi_az'] === true;
    const saving = monthlySaving(
      this.catalog.rdsHourly(resource.region, type, engine, multiAz),
      this.catalog.rdsHourly(resource.region, target.type, engine, multiAz),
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
}

/** Uses the level held for several points, because one slow outlier in the baseline would make the guard useless. */
function latencyGuard(metric: MetricName, baseline: Load): Guard {
  const normal = Math.max(baseline.sustained, baseline.held);
  return guard(metric, 'above', Math.max(MIN_LATENCY_GUARD_SECONDS, normal * LATENCY_GROWTH));
}
