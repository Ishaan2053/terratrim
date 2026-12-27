import { describe, expect, it } from 'vitest';
import type { ManagedResource, MetricName, Recommendation, Refusal, Series } from '../../src/core/types.js';
import { createAnalysis } from '../support/analysis.js';
import { catalog, fine, GIB, HOUR, hourly, PERIODS, RANGE, resource } from './fixtures.js';

const analysis = await createAnalysis(catalog);

type Loads = Partial<Record<MetricName, number | Series | null>>;

const QUIET: Record<ManagedResource['kind'], Loads> = {
  ec2: { cpu_percent: 20, memory_used_percent: 30, network_bytes_per_second: 1e6, status_check_failed: 0 },
  rds: {
    cpu_percent: 20,
    freeable_memory_bytes: 12 * GIB,
    db_connections: 50,
    read_latency_seconds: 0.002,
    write_latency_seconds: 0.004,
  },
  ebs: { volume_iops: 500, volume_throughput_mibps: 20, volume_peak_iops: 500, volume_peak_throughput_mibps: 20 },
};

function result(it: ManagedResource, loads: Loads = {}, tags: Record<string, string> = {}, range = RANGE) {
  const series = Object.entries({ ...QUIET[it.kind], ...loads }).flatMap(([metric, value]) => {
    if (value === null) return [];
    return [typeof value === 'number' ? hourly(metric as MetricName, value) : value];
  });
  return analysis.evaluate({ resource: it, tags, series, range });
}
function accepted(...args: Parameters<typeof result>): Recommendation {
  const r = result(...args);
  if (!r.ok) throw new Error(`refused: ${r.refusal.code} ${r.refusal.detail}`);
  return r.recommendation;
}
function refused(...args: Parameters<typeof result>): Refusal {
  const r = result(...args);
  if (r.ok) throw new Error('expected a refusal');
  return r.refusal;
}
const threshold = (r: Recommendation, metric: MetricName) => r.guards.find((g) => g.metric === metric)?.threshold;

const ec2 = (attributes: Record<string, unknown> = {}) =>
  resource('ec2', { instance_type: 'm5.xlarge', ...attributes });
const rds = (attributes: Record<string, unknown> = {}) =>
  resource('rds', { instance_class: 'db.m5.xlarge', engine: 'postgres', multi_az: false, ...attributes });
const ebs = (size: number, attributes: Record<string, unknown> = {}) =>
  resource('ebs', { type: 'gp2', size, ...attributes });

describe('all kinds', () => {
  it.each([ec2(), rds(), ebs(100)])('$kind can be opted out by tag', (it) => {
    expect(refused(it, {}, { 'terratrim:ignore': 'true' })).toMatchObject({ detail: 'opted out by tag' });
    expect(result(it, {}, { 'terratrim:ignore': 'false' }).ok).toBe(true);
  });

  it.each([ec2(), rds(), ebs(100)])('$kind is guarded only by metrics that are fetched', (it) => {
    for (const guard of accepted(it).guards) expect(analysis.metricsFor(it.kind)).toContain(guard.metric);
  });

  it('refuses autoscaled resources', () => {
    expect(refused(ec2(), {}, { 'aws:autoscaling:groupName': 'web' }).code).toBe('autoscaled');
  });

  it('needs 14 days', () => {
    expect(refused(ec2(), {}, {}, { ...RANGE, from: RANGE.from + 1 }).code).toBe('insufficient-data');
  });

  it('needs 90% of the periods, counting only usable points inside the range', () => {
    const cpu = hourly('cpu_percent', 20);
    const enough = Math.ceil(PERIODS * 0.9);
    const keep = (n: number): Series => ({ ...cpu, points: cpu.points.slice(PERIODS - n) });
    expect(result(ec2(), { cpu_percent: keep(enough) }).ok).toBe(true);
    expect(refused(ec2(), { cpu_percent: keep(enough - 1) }).code).toBe('insufficient-data');

    const padded = keep(enough - 1);
    padded.points = [
      { t: RANGE.from - HOUR, v: 20 },
      ...padded.points.map((p, i) => (i === 0 ? { ...p, v: Number.NaN } : p)),
      { t: RANGE.to, v: 20 },
    ];
    expect(refused(ec2(), { cpu_percent: padded }).code).toBe('insufficient-data');
  });
});

describe('ec2', () => {
  it('recommends one size down with projected load', () => {
    const r = accepted(ec2());
    expect(r.changes).toEqual([{ attribute: 'instance_type', from: 'm5.xlarge', to: 'm5.large' }]);
    expect(r.monthlySavingUsd).toBe(70.08);
    expect(r.evidence[0]).toMatchObject({
      label: 'CPU',
      observed: 'p99 20%, peak 20%',
      projected: 'p99 40%, peak 40%',
    });
  });

  it('scales by the real vCPU and memory ratio, not by half', () => {
    // 64 -> 48 vCPU: 50% becomes 66.7%, which would be refused if halving were assumed.
    const r = accepted(ec2({ instance_type: 'm5.16xlarge' }), { cpu_percent: 50, memory_used_percent: 55 });
    expect(r.evidence[0]?.projected).toBe('p99 66.7%, peak 66.7%');
    expect(r.evidence[1]?.projected).toBe('p99 73.3%, peak 73.3%');
  });

  it.each([
    ['cpu_percent', 35],
    ['memory_used_percent', 40],
  ] as const)('allows sustained %s up to exactly %d%% and no further', (metric, limit) => {
    expect(result(ec2(), { [metric]: limit }).ok).toBe(true);
    expect(refused(ec2(), { [metric]: limit + 0.1 }).code).toBe('already-right-sized');
  });

  it('forgives rare busy periods in p99 but not a peak that would saturate', () => {
    const spikes = (v: number, count: number) => ({ cpu_percent: hourly('cpu_percent', 20, Array(count).fill(v)) });
    expect(result(ec2(), spikes(44, 3)).ok).toBe(true);
    expect(result(ec2(), spikes(44, 4)).ok).toBe(false);
    expect(result(ec2(), spikes(46, 1)).ok).toBe(false);
  });

  it('distinguishes no memory metric from a patchy one', () => {
    expect(refused(ec2(), { memory_used_percent: null }).code).toBe('missing-memory-metric');
    const empty = { ...hourly('memory_used_percent', 30), points: [] };
    expect(refused(ec2(), { memory_used_percent: empty }).code).toBe('missing-memory-metric');
    const patchy = { ...empty, points: hourly('memory_used_percent', 30).points.slice(100) };
    expect(refused(ec2(), { memory_used_percent: patchy }).code).toBe('insufficient-data');
  });

  it('checks peak network against the smaller instance, in bits', () => {
    // Five minutes in the hour, which burst credits cover.
    const burst = (gbps: number) => ({
      network_bytes_per_second: fine('network_bytes_per_second', (i) => (i === 6 ? (gbps * 1e9) / 8 : 0)),
    });
    expect(result(ec2(), burst(6.2)).ok).toBe(true);
    expect(refused(ec2(), burst(7.1)).detail).toContain('Peak network');
    expect(refused(ec2(), { network_bytes_per_second: null }).code).toBe('insufficient-data');
  });

  it('checks sustained network against the baseline and not the burst figure', () => {
    const steady = (gbps: number) => ({ network_bytes_per_second: (gbps * 1e9) / 8 });
    // m5.large sustains 0.75 Gbps, of which 70% is 0.525.
    const r = accepted(ec2(), steady(0.52));
    expect(r.evidence.at(-1)?.limit).toBe('peak 7 Gbps, busiest hour 0.525 Gbps');
    expect(r.caveats.join()).toContain('it sustains 0.75 Gbps. The watch cannot see network throttling');
    expect(refused(ec2(), steady(0.53)).detail).toContain('safely sustain');
  });

  it('accepts only little traffic when the baseline is not known', () => {
    const steady = (gbps: number) => ({ network_bytes_per_second: (gbps * 1e9) / 8 });
    const unknown = ec2({ instance_type: 'm4.xlarge' });
    const analyse = (gbps: number) =>
      createAnalysis({
        ...catalog,
        ec2: (type) => {
          const found = catalog.ec2(type);
          return found && { ...found, networkGbps: { value: 10, burst: true }, networkBaselineGbps: null };
        },
      }).then((service) =>
        service.evaluate({
          resource: unknown,
          tags: {},
          range: RANGE,
          series: Object.entries({ ...QUIET.ec2, ...steady(gbps) }).map(([name, v]) =>
            hourly(name as MetricName, v as number),
          ),
        }),
      );
    return Promise.all([
      expect(analyse(0.24)).resolves.toMatchObject({ ok: true }),
      expect(analyse(0.26)).resolves.toMatchObject({ refusal: { code: 'already-right-sized' } }),
    ]);
  });

  it('refuses an instance whose status checks were failing before the change', () => {
    expect(refused(ec2(), { status_check_failed: 1 }).detail).toContain('already failing');
    const reboot = hourly('status_check_failed', 0, [1, 1]);
    expect(result(ec2(), { status_check_failed: reboot }).ok).toBe(true);
  });

  it('warns about burst bandwidth and unpublished limits', () => {
    const warns = (type: string, text: string) =>
      accepted(ec2({ instance_type: type })).caveats.some((c) => c.includes(text));
    expect(warns('m5.xlarge', 'burst figure')).toBe(true);
    expect(warns('m5.16xlarge', 'burst figure')).toBe(false);
    expect(warns('m4.xlarge', 'network headroom was not checked')).toBe(true);
  });

  it.each([
    ['t3.large', 'burstable'],
    ['m5d.xlarge', 'local-storage'],
    ['nope.large', 'unknown-type'],
    ['m5.large', 'already-right-sized'],
    ['x9.xlarge', 'no-saving'],
    ['y9.xlarge', 'no-saving'],
    [undefined, 'unknown-type'],
  ])('refuses %s as %s', (instance_type, code) => {
    expect(refused(ec2({ instance_type })).code).toBe(code);
  });

  it('refuses when list prices do not apply', () => {
    expect(refused(ec2({ tenancy: 'dedicated' })).code).toBe('no-saving');
    expect(refused(ec2({ instance_lifecycle: 'spot' })).code).toBe('no-saving');
    expect(refused({ ...ec2(), region: 'xx-1' }).code).toBe('no-saving');
    expect(result(ec2({ tenancy: 'default' })).ok).toBe(true);
  });

  it.each([ec2, rds, (more: Record<string, unknown>) => ebs(100, more)])(
    'knows only the prices of the region itself, not of its Outposts and Local Zones',
    (make) => {
      expect(result(make({ availability_zone: 'us-east-1a' })).ok).toBe(true);
      expect(result(make({ outpost_arn: '' })).ok).toBe(true);
      expect(refused(make({ availability_zone: 'us-east-1a', outpost_arn: 'arn:x' })).code).toBe('no-saving');
      for (const availability_zone of ['us-east-1-bos-1a', 'us-east-1-wl1-bos-wlz-1']) {
        expect(refused(make({ availability_zone })).code).toBe('no-saving');
      }
    },
  );

  it('sets guards above the projection, with a floor and a cap', () => {
    const at = (v: number) =>
      threshold(accepted(ec2(), { cpu_percent: hourly('cpu_percent', 10, [v]) }), 'cpu_percent');
    expect(at(10)).toBe(50);
    expect(at(30)).toBeCloseTo(66);
    expect(at(45)).toBe(95);
  });
});

describe('rds', () => {
  it('recommends one class down', () => {
    const r = accepted(rds());
    expect(r.changes).toEqual([{ attribute: 'instance_class', from: 'db.m5.xlarge', to: 'db.m5.large' }]);
    expect(r.monthlySavingUsd).toBe(70.08);
    expect(accepted(rds({ multi_az: true })).monthlySavingUsd).toBe(140.16);
  });

  it.each(['oracle-ee', 'sqlserver-se', 'aurora-mysql', 'constructor', undefined])('refuses engine %s', (engine) => {
    expect(refused(rds({ engine })).code).toBe('unsupported-engine');
  });

  it('needs freeable memory above what is removed plus a margin', () => {
    // 16 -> 8 GiB removes 8, margin is 0.8.
    expect(result(rds(), { freeable_memory_bytes: 8.9 * GIB }).ok).toBe(true);
    expect(refused(rds(), { freeable_memory_bytes: 8.8 * GIB }).code).toBe('already-right-sized');
    const dip = hourly('freeable_memory_bytes', 12 * GIB, [8 * GIB]);
    expect(refused(rds(), { freeable_memory_bytes: dip }).code).toBe('already-right-sized');
  });

  it.each([
    // 8 GiB * 0.9 / divisor * 0.8
    ['postgres', 648],
    ['mysql', 491],
    ['mariadb', 245],
  ])('checks connections against the default for %s', (engine, limit) => {
    expect(result(rds({ engine }), { db_connections: limit }).ok).toBe(true);
    expect(refused(rds({ engine }), { db_connections: limit + 1 }).detail).toContain('connections');
  });

  it('caps the postgres default at 5000 connections', () => {
    const big = rds({ instance_class: 'db.m5.16xlarge' });
    const free = { freeable_memory_bytes: 200 * GIB };
    expect(result(big, { ...free, db_connections: 4000 }).ok).toBe(true);
    expect(result(big, { ...free, db_connections: 4001 }).ok).toBe(false);
  });

  it('guards latency relative to the baseline without letting one outlier set it', () => {
    const read = hourly('read_latency_seconds', 0.02, [5]);
    const r = accepted(rds(), { read_latency_seconds: read });
    expect(threshold(r, 'read_latency_seconds')).toBeCloseTo(0.04);
    expect(threshold(r, 'write_latency_seconds')).toBe(0.01);
    const weeklyBatch = hourly('read_latency_seconds', 0.02, [0.5, 0.5, 0.5]);
    expect(threshold(accepted(rds(), { read_latency_seconds: weeklyBatch }), 'read_latency_seconds')).toBe(1);
  });

  it('guards connections only when the default limit applies', () => {
    const at = (parameter_group_name: string) => threshold(accepted(rds({ parameter_group_name })), 'db_connections');
    expect(at('default.postgres16')).toBeGreaterThan(648);
    expect(at('tuned')).toBeUndefined();
  });

  it('explains when the outage happens', () => {
    const caveats = (apply_immediately: unknown) => accepted(rds({ apply_immediately })).caveats.join(' ');
    expect(caveats(true)).toContain('as soon as this is applied');
    expect(caveats(null)).toContain('maintenance window');
    expect(caveats(true)).toContain('max_connections');
  });

  it('applies the shared instance refusals', () => {
    expect(refused(rds({ instance_class: 'db.t3.large' })).code).toBe('burstable');
    expect(refused(rds({ instance_class: 'db.m5d.xlarge' })).code).toBe('local-storage');
    expect(refused(rds({ instance_class: 'db.x9.xlarge' })).code).toBe('no-saving');
  });
});

describe('ebs', () => {
  const load = (iops: number, mibps: number): Loads => ({
    volume_iops: iops,
    volume_throughput_mibps: mibps,
    volume_peak_iops: iops,
    volume_peak_throughput_mibps: mibps,
  });
  const changes = (size: number, iops: number, mibps: number) =>
    accepted(ebs(size), load(iops, mibps)).changes.map((c) => [c.attribute, c.from, c.to]);
  const type = ['type', 'gp2', 'gp3'];

  // Without IOPS the provider sends the gp2 figure from state. Without throughput AWS may provision, and bill, that of gp2.
  it('always states IOPS and throughput, also at the baseline', () => {
    const baseline = [type, ['iops', null, 3000], ['throughput', null, 125]];
    expect(changes(100, 500, 20)).toEqual(baseline);
    expect(accepted(ebs(100)).monthlySavingUsd).toBe(2);
    // The headroom would pass 3000 IOPS, but a burst on gp2 cannot.
    expect(changes(1000, 3000, 20)).toEqual(baseline);
    expect(changes(4000, 2500, 100)).toEqual(baseline);
  });

  it('provisions observed peaks with headroom', () => {
    expect(changes(4000, 5000, 150)).toEqual([type, ['iops', null, 6000], ['throughput', null, 180]]);
    const r = accepted(ebs(4000), load(5000, 150));
    expect(r.monthlySavingUsd).toBe(80 - 15 - 2.2);
  });

  it('does not buy more than gp2 could deliver', () => {
    expect(changes(100, 500, 128)).toEqual([type, ['iops', null, 3000], ['throughput', null, 128]]);
    expect(changes(6000, 15_000, 240)).toEqual([type, ['iops', null, 16_000], ['throughput', null, 250]]);
  });

  it('raises IOPS when throughput needs it', () => {
    // Beyond real gp2, but bad metrics must not produce a volume AWS rejects.
    expect(changes(8000, 100, 1000)).toEqual([type, ['iops', null, 4000], ['throughput', null, 1000]]);
  });

  it('refuses when the extra performance costs more than the saving', () => {
    // 200 GiB saves $4; 250 MiB/s adds $5.
    expect(refused(ebs(200), { volume_throughput_mibps: 230 }).code).toBe('no-saving');
    // Break-even is not a saving: 250 GiB saves exactly $5.
    expect(refused(ebs(250), { volume_throughput_mibps: 230 }).code).toBe('no-saving');
    expect(result(ebs(251), { volume_throughput_mibps: 230 }).ok).toBe(true);
  });

  it('provisions for the busiest minute, not the average that hides it', () => {
    // 9000 IOPS for one minute in five.
    const minutes = { volume_iops: 1800, volume_peak_iops: 9000 };
    expect(accepted(ebs(3000), minutes).changes[1]?.to).toBe(9000);
  });

  it('keeps the IOPS of gp2 when the busiest minute is not known', () => {
    const r = accepted(ebs(3000), { volume_iops: 1800, volume_peak_iops: null, volume_peak_throughput_mibps: null });
    expect(r.changes[1]?.to).toBe(9000);
    expect(r.caveats.join()).toContain('no figures per minute');
    expect(threshold(r, 'volume_throughput_mibps')).toBe(118.75);
  });

  it('does not take better performance than gp2 had for harm', () => {
    // At 300 IOPS the volume was held at its gp2 baseline.
    const small = accepted(ebs(100), load(300, 20)).guards.find((g) => g.metric === 'volume_iops');
    expect(small).toMatchObject({ breachWhen: 'below', threshold: 0, required: true });
    // Here gp2 could do 9000, and gp3 gets only 3000.
    expect(threshold(accepted(ebs(3000), load(1000, 20)), 'volume_peak_iops')).toBe(2850);
    expect(threshold(accepted(ebs(3000), load(1000, 20)), 'volume_peak_throughput_mibps')).toBe(118.75);
    expect(threshold(accepted(ebs(4000), load(1000, 250)), 'volume_throughput_mibps')).toBe(0);
  });

  it('refuses other types, unknown sizes, missing prices and Outposts', () => {
    expect(refused(ebs(100, { type: 'io2' })).code).toBe('already-right-sized');
    expect(refused(ebs(Number.NaN)).code).toBe('unknown-type');
    expect(refused({ ...ebs(100), region: 'xx-1' }).code).toBe('no-saving');
    expect(refused(ebs(100, { outpost_arn: 'arn:x' })).code).toBe('no-saving');
  });
});
