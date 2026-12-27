import type { Catalog, EbsPrices, InstanceSpec } from '../../src/core/ports.js';
import type { ManagedResource, MetricName, Series, TimeRange } from '../../src/core/types.js';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const GIB = 1024 ** 3;
export const RANGE: TimeRange = { from: 1_800_000_000_000, to: 1_800_000_000_000 + 14 * DAY };
export const PERIODS = 14 * 24;

const spec = (type: string, vcpu: number, memoryGiB: number, more: Partial<InstanceSpec> = {}): InstanceSpec => ({
  type,
  family: type.slice(0, type.lastIndexOf('.')),
  vcpu,
  memoryGiB,
  networkGbps: { value: 10, burst: true },
  networkBaselineGbps: null,
  localStorage: false,
  burstable: false,
  ...more,
});

export const SPECS: InstanceSpec[] = [
  spec('m5.large', 2, 8, { networkBaselineGbps: 0.75 }),
  spec('m5.xlarge', 4, 16, { networkBaselineGbps: 1.25 }),
  spec('m5.12xlarge', 48, 192, { networkGbps: { value: 12, burst: false }, networkBaselineGbps: 12 }),
  spec('m5.16xlarge', 64, 256, { networkGbps: { value: 20, burst: false }, networkBaselineGbps: 20 }),
  spec('m4.large', 2, 8, { networkGbps: null }),
  spec('m4.xlarge', 4, 16),
  spec('t3.large', 2, 8, { burstable: true }),
  spec('m5d.large', 2, 8, { localStorage: true }),
  spec('m5d.xlarge', 4, 16, { localStorage: true }),
  spec('x9.large', 2, 8),
  spec('x9.xlarge', 4, 16),
  spec('y9.large', 2, 8),
  spec('y9.xlarge', 4, 16),
];
const HOURLY: Record<string, number> = {
  'm5.large': 0.096,
  'm5.xlarge': 0.192,
  'm5.12xlarge': 2.304,
  'm5.16xlarge': 3.072,
  'm4.large': 0.1,
  'm4.xlarge': 0.2,
  'x9.xlarge': 0.2,
  'y9.large': 0.2,
  'y9.xlarge': 0.2,
};
export const EBS_PRICES: EbsPrices = {
  gp2GiBMonth: 0.1,
  gp3GiBMonth: 0.08,
  gp3IopsMonth: 0.005,
  gp3ThroughputMonth: 0.04,
};

const find = (type: string) => SPECS.find((s) => s.type === type) ?? null;
const price = (region: string, type: string) => (region === 'us-east-1' ? (HOURLY[type] ?? null) : null);

export const catalog: Catalog = {
  publishedAt: '2026-01-01T00:00:00Z',
  ec2: find,
  rds: (name) => find(name.replace(/^db\./, '')),
  nextSmaller: (_kind, type) => {
    const bare = type.replace(/^db\./, '');
    const family = SPECS.filter((s) => s.family === find(bare)?.family);
    const smaller = family[family.findIndex((s) => s.type === bare) - 1];
    return smaller ? type.replace(bare, smaller.type) : null;
  },
  ec2Hourly: price,
  rdsHourly: (region, name, _engine, multiAz) => {
    const single = price(region, name.replace(/^db\./, ''));
    return single === null ? null : single * (multiAz ? 2 : 1);
  },
  ebs: (region) => (region === 'us-east-1' ? EBS_PRICES : null),
};

const TYPES = { ec2: 'aws_instance', rds: 'aws_db_instance', ebs: 'aws_ebs_volume' } as const;

export function resource(kind: ManagedResource['kind'], attributes: Record<string, unknown>): ManagedResource {
  return {
    address: `${TYPES[kind]}.it`,
    modulePath: [],
    type: TYPES[kind],
    name: 'it',
    kind,
    id: 'id-1',
    region: 'us-east-1',
    attributes,
  };
}

/** Hourly points filling RANGE. An array sets the first values and `rest` fills the remainder. */
export function hourly(metric: MetricName, rest: number, first: number[] = []): Series {
  const points = Array.from({ length: PERIODS }, (_, i) => ({ t: RANGE.from + i * HOUR, v: first[i] ?? rest }));
  return { metric, periodSeconds: 3600, points };
}

/** Five-minute points filling RANGE, for what an hourly average would hide. */
export function fine(metric: MetricName, at: (index: number) => number): Series {
  const points = Array.from({ length: PERIODS * 12 }, (_, i) => ({ t: RANGE.from + (i * HOUR) / 12, v: at(i) }));
  return { metric, periodSeconds: 300, points };
}
