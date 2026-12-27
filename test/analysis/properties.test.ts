import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { judge } from '../../src/analysis/judge.js';
import type { ManagedResource, MetricName, RuleResult, Series } from '../../src/core/types.js';
import { createAnalysis } from '../support/analysis.js';
import { catalog, DAY, EBS_PRICES, GIB, hourly, RANGE, resource, SPECS } from './fixtures.js';

const analysis = await createAnalysis(catalog);
const RUNS = { numRuns: 600 };

interface Case {
  resource: ManagedResource;
  /** Base level per metric, plus the first few points, which act as spikes. */
  loads: { metric: MetricName; base: number; spikes: number[] }[];
}

/** Single spikes, or a level held for several points, which is what trips a guard. */
const levels = (min: number, max: number) => {
  const level = fc.double({ min, max, noNaN: true });
  return fc.oneof(
    fc.array(level, { maxLength: 8 }),
    level.map((v) => [v, v, v]),
  );
};
/** Mostly light load, so that a good share of cases ends in a recommendation. */
const load = (metric: MetricName, max: number) =>
  fc.record({
    metric: fc.constant(metric),
    base: fc.oneof(
      { weight: 4, arbitrary: fc.double({ min: 0, max: max / 2, noNaN: true }) },
      { weight: 1, arbitrary: fc.double({ min: 0, max, noNaN: true }) },
    ),
    spikes: fc.oneof(levels(0, max * 0.75), levels(0, max)),
  });

// Repeats make resizable types common enough next to the ones that are always refused.
const types = [...SPECS.map((s) => s.type), ...Array<string>(8).fill('m5.xlarge'), 'm5.16xlarge', 'm5.16xlarge'];
const ec2Case: fc.Arbitrary<Case> = fc.record({
  resource: fc.constantFrom(...types).map((t) => resource('ec2', { instance_type: t })),
  loads: fc.tuple(
    load('cpu_percent', 48),
    load('memory_used_percent', 52),
    load('network_bytes_per_second', 1.2e9),
    load('status_check_failed', 0),
  ),
});
const rdsCase: fc.Arbitrary<Case> = fc.record({
  resource: fc
    .record({ t: fc.constantFrom(...types), engine: fc.constantFrom('postgres', 'mysql', 'mariadb') })
    .map(({ t, engine }) => resource('rds', { instance_class: `db.${t}`, engine, parameter_group_name: 'default.x' })),
  loads: fc.tuple(
    load('cpu_percent', 48),
    fc.record({
      metric: fc.constant<MetricName>('freeable_memory_bytes'),
      base: fc.double({ min: 9 * GIB, max: 16 * GIB, noNaN: true }),
      spikes: fc.oneof(levels(9 * GIB, 16 * GIB), levels(7 * GIB, 16 * GIB)),
    }),
    load('db_connections', 450),
    load('read_latency_seconds', 0.1),
    load('write_latency_seconds', 0.1),
  ),
});
const inBusiestMinute = ({ metric, base, spikes }: Case['loads'][number], burst: number) => ({
  metric: metric === 'volume_iops' ? ('volume_peak_iops' as const) : ('volume_peak_throughput_mibps' as const),
  base: base * burst,
  spikes: spikes.map((v) => v * burst),
});
const ebsCase: fc.Arbitrary<Case> = fc.record({
  // Small volumes are where paying for extra throughput can cancel the saving.
  resource: fc
    .oneof(fc.integer({ min: 1, max: 250 }), fc.integer({ min: 1, max: 16_384 }))
    .map((size) => resource('ebs', { type: 'gp2', size })),
  loads: fc.oneof(
    fc.tuple(load('volume_iops', 17_000), load('volume_throughput_mibps', 260)),
    fc
      .tuple(
        load('volume_iops', 17_000),
        load('volume_throughput_mibps', 260),
        fc.double({ min: 1, max: 3, noNaN: true }),
      )
      .map(([iops, mibps, burst]) => [iops, mibps, inBusiestMinute(iops, burst), inBusiestMinute(mibps, burst)]),
  ),
});
const anyCase = fc.oneof(ec2Case, rdsCase, ebsCase);

const toSeries = (c: Case): Series[] => c.loads.map((l) => hourly(l.metric, l.base, l.spikes));
const run = (c: Case): RuleResult =>
  analysis.evaluate({ resource: c.resource, tags: {}, series: toSeries(c), range: RANGE });

function heavier(c: Case, factors: number[]): Case {
  const loads = c.loads.map((l, i) => {
    const f = factors[i] ?? 1;
    const scale = (v: number) => (l.metric === 'freeable_memory_bytes' ? v / f : v * f);
    return { ...l, base: scale(l.base), spikes: l.spikes.map(scale) };
  });
  return { ...c, loads };
}

/** What the metrics would look like after the change if the workload repeats exactly. */
function replay(c: Case, result: RuleResult): Series[] {
  if (!result.ok) return [];
  const type = c.resource.attributes['instance_type'] ?? c.resource.attributes['instance_class'];
  const next = result.recommendation.changes[0]!.to;
  const spec = (t: unknown) => SPECS.find((s) => s.type === String(t).replace(/^db\./, ''));
  const [from, to] = [spec(type), spec(next)];
  return toSeries(c).map((s) => ({
    ...s,
    points: s.points.map((p) => {
      if (!from || !to) return p;
      if (s.metric === 'cpu_percent') return { ...p, v: (p.v * from.vcpu) / to.vcpu };
      if (s.metric === 'memory_used_percent') return { ...p, v: (p.v * from.memoryGiB) / to.memoryGiB };
      if (s.metric === 'freeable_memory_bytes') return { ...p, v: p.v - (from.memoryGiB - to.memoryGiB) * GIB };
      return p;
    }),
  }));
}

describe('properties', () => {
  it('generates enough recommendations and refusals to mean something', async () => {
    for (const arbitrary of [ec2Case, rdsCase, ebsCase]) {
      const ok = (await fc.sample(arbitrary, { numRuns: 400, seed: 1 })).filter((c) => run(c).ok).length;
      expect(ok).toBeGreaterThan(40);
      expect(ok).toBeLessThan(360);
    }
  });

  it('never recommends something that costs more', async () => {
    await fc.assert(
      fc.property(anyCase, (c) => {
        const r = run(c);
        if (!r.ok) return;
        const { changes, monthlySavingUsd } = r.recommendation;
        expect(monthlySavingUsd).toBeGreaterThan(0);
        if (c.resource.kind !== 'ebs') return;
        const get = (name: string, base: number) => Number(changes.find((x) => x.attribute === name)?.to ?? base);
        const size = Number(c.resource.attributes['size']);
        const after =
          size * EBS_PRICES.gp3GiBMonth +
          (get('iops', 3000) - 3000) * EBS_PRICES.gp3IopsMonth +
          (get('throughput', 125) - 125) * EBS_PRICES.gp3ThroughputMonth;
        expect(after).toBeLessThan(size * EBS_PRICES.gp2GiBMonth);
        expect(monthlySavingUsd).toBeCloseTo(size * EBS_PRICES.gp2GiBMonth - after, 1);
      }),
      RUNS,
    );
  });

  it('always provisions gp3 for the observed peak and within AWS limits', async () => {
    await fc.assert(
      fc.property(ebsCase, (c) => {
        const r = run(c);
        if (!r.ok) return;
        const get = (name: string, base: number) =>
          Number(r.recommendation.changes.find((x) => x.attribute === name)?.to ?? base);
        const [iops, throughput] = [get('iops', 3000), get('throughput', 125)];
        const peaks = toSeries(c).map((s) => Math.max(...s.points.map((p) => p.v)));
        expect(iops).toBeGreaterThanOrEqual(peaks[0]!);
        expect(throughput).toBeGreaterThanOrEqual(peaks[1]!);
        expect(throughput).toBeLessThanOrEqual(iops * 0.25);
        expect(iops).toBeLessThanOrEqual(Math.max(3000, 500 * Number(c.resource.attributes['size'])));
      }),
      RUNS,
    );
  });

  it('never turns a refusal into a recommendation when load grows', async () => {
    const factors = fc.array(fc.double({ min: 1, max: 3, noNaN: true }), { minLength: 5, maxLength: 5 });
    await fc.assert(
      fc.property(anyCase, factors, (c, f) => {
        if (!run(c).ok) expect(run(heavier(c, f)).ok).toBe(false);
      }),
      RUNS,
    );
  });

  it('judges a workload that behaves exactly as projected to be healthy', async () => {
    await fc.assert(
      fc.property(anyCase, (c) => {
        const r = run(c);
        if (!r.ok) return;
        const verdict = judge({
          guards: r.recommendation.guards,
          series: replay(c, r),
          deployedAt: RANGE.from,
          now: RANGE.to,
          soakMs: 14 * DAY,
          deadlineMs: 20 * DAY,
        });
        expect(verdict.verdict).toBe('healthy');
      }),
      RUNS,
    );
  });
});
