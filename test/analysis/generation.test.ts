import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { judge } from '../../src/analysis/judge.js';
import { loadCatalog } from '../../src/aws/catalog.js';
import type { ManagedResource, MetricName, Recommendation, Refusal } from '../../src/core/types.js';
import { createAnalysis } from '../support/analysis.js';
import { DAY, hourly, RANGE, resource } from './fixtures.js';

/** These run on the shipped catalog, because whether a newer generation is cheaper is a question of real prices. */
const catalog = loadCatalog();
const analysis = await createAnalysis(catalog);

type Loads = Partial<Record<MetricName, number | null>>;
const BUSY: Loads = {
  cpu_percent: 60,
  memory_used_percent: 70,
  network_bytes_per_second: 1e6,
  status_check_failed: 0,
};

const ec2 = (instance_type: string, region = 'us-east-1', more: Record<string, unknown> = {}): ManagedResource => ({
  ...resource('ec2', { instance_type, ...more }),
  region,
});
function run(it: ManagedResource, loads: Loads = {}) {
  const series = Object.entries({ ...BUSY, ...loads }).flatMap(([metric, value]) =>
    value === null ? [] : [hourly(metric as MetricName, value)],
  );
  return analysis.evaluate({ resource: it, tags: {}, series, range: RANGE });
}
function accepted(...args: Parameters<typeof run>): Recommendation {
  const r = run(...args);
  if (!r.ok) throw new Error(`refused: ${r.refusal.code} ${r.refusal.detail}`);
  return r.recommendation;
}
function refused(...args: Parameters<typeof run>): Refusal {
  const r = run(...args);
  if (r.ok) throw new Error(`accepted: ${r.recommendation.changes[0]?.to}`);
  return r.refusal;
}
const target = (...args: Parameters<typeof run>) => accepted(...args).changes[0]?.to;

describe('newer generation', () => {
  it.each([
    ['m5.xlarge', 'm6a.xlarge', 14.02],
    ['c5.2xlarge', 'c6a.2xlarge', 24.82],
    ['r5.large', 'r6a.large', 9.2],
  ])('moves a busy %s to %s', (from, to, saving) => {
    const r = accepted(ec2(from));
    expect(r.changes).toEqual([{ attribute: 'instance_type', from, to }]);
    expect(r.monthlySavingUsd).toBeCloseTo(saving, 1);
  });

  it('does not need a memory metric, because the memory stays the same', () => {
    expect(target(ec2('m5.xlarge'), { memory_used_percent: null })).toBe('m6a.xlarge');
  });

  it('says what changes with the processor', () => {
    const caveats = (type: string) => accepted(ec2(type)).caveats.join('\n');
    for (const text of ['AVX-512', 'Savings Plans for m5', 'ENA Linux driver 2.2.9', 'Availability Zone', 'stops']) {
      expect(caveats('m5.xlarge')).toContain(text);
    }
    expect(caveats('c5.large')).toContain('3600 EBS IOPS');
    expect(caveats('c5.xlarge')).not.toContain('EBS IOPS');
  });

  it.each([
    ['m4.xlarge', 'Xen, so the image may lack drivers'],
    ['c4.xlarge', 'Xen'],
    ['r4.xlarge', 'Xen'],
    ['m6i.xlarge', 'its successors cost the same or more'],
    ['m5a.xlarge', 'm6a costs more'],
    ['m6g.xlarge', 'Arm'],
    ['m5.metal', 'metal'],
    ['c5.9xlarge', 'no equal size'],
    ['c5.18xlarge', 'no equal size'],
  ])('leaves a busy %s alone: %s', (type) => {
    expect(refused(ec2(type)).code).toBe('already-right-sized');
  });

  it.each([
    ['cpu_percent', 70, 70.1],
    ['network_bytes_per_second', (8.7 * 1e9) / 8, (8.8 * 1e9) / 8],
  ] as const)('allows %s up to its limit and no further', (metric, most, tooMuch) => {
    expect(target(ec2('m5.xlarge'), { [metric]: most })).toBe('m6a.xlarge');
    expect(refused(ec2('m5.xlarge'), { [metric]: tooMuch }).code).toBe('already-right-sized');
  });

  it('refuses when list prices do not apply', () => {
    expect(refused(ec2('m5.xlarge', 'us-east-1', { tenancy: 'dedicated' })).code).toBe('no-saving');
    expect(refused(ec2('m5.xlarge', 'us-east-1', { instance_lifecycle: 'spot' })).code).toBe('no-saving');
    expect(refused(ec2('m5.xlarge', 'xx-1')).code).toBe('no-saving');
  });
});

describe('several rules for one resource', () => {
  const IDLE: Loads = { cpu_percent: 10, memory_used_percent: 20 };

  it('proposes only the largest saving', () => {
    // In Mumbai m6a costs 45% less, but the smaller size saves 50%.
    for (const region of ['us-east-1', 'ap-south-1']) {
      expect(accepted(ec2('m5.xlarge', region), IDLE).changes).toEqual([
        { attribute: 'instance_type', from: 'm5.xlarge', to: 'm5.large' },
      ]);
    }
  });

  it('can prefer the newer generation where the next size down is close', () => {
    // 64 to 48 vCPU saves 25%, less than the 45% of the newer generation in Mumbai.
    expect(target(ec2('m5.16xlarge', 'ap-south-1'), IDLE)).toBe('m6a.16xlarge');
    expect(target(ec2('m5.16xlarge', 'us-east-1'), IDLE)).toBe('m5.12xlarge');
  });

  it('offers the other change when the larger one is refused', () => {
    expect(target(ec2('m5.large'), IDLE)).toBe('m6a.large');
  });

  it('explains a refusal with the first rule', () => {
    expect(refused(ec2('m6i.xlarge'), { ...IDLE, memory_used_percent: null }).code).toBe('missing-memory-metric');
  });

  it('fetches what any of the rules needs, once', () => {
    const names = analysis.metricsFor('ec2');
    expect(names).toEqual([...new Set(names)]);
    expect(names).toContain('memory_used_percent');
  });
});

describe('properties on the shipped catalog', () => {
  const regions = ['us-east-1', 'us-west-2', 'eu-west-1', 'ap-south-1'];
  const sizes = ['large', 'xlarge', '2xlarge', '4xlarge', '8xlarge', '9xlarge', '12xlarge', '16xlarge', '24xlarge'];
  const families = ['m5', 'c5', 'r5', 'm4', 'c4', 'r4', 'm5a', 'm5d', 'm6i', 'm6a', 'm6g', 'c7g', 't3', 'm7a'];
  const known = families.flatMap((f) => sizes.map((s) => `${f}.${s}`)).filter((type) => catalog.ec2(type));
  const level = (max: number) => fc.double({ min: 0, max, noNaN: true });
  const anyCase = fc.record({
    type: fc.oneof(fc.constantFrom(...known), fc.constantFrom(...known.filter((t) => /^[mcr]5\./.test(t)))),
    region: fc.constantFrom(...regions),
    loads: fc.record({
      cpu_percent: level(90),
      memory_used_percent: fc.option(level(95)),
      network_bytes_per_second: level(1.5e9),
    }),
  });
  const arm = (type: string) => /^[a-z]+\d+g/.test(type);

  it('keeps the architecture, stays off local disks and costs less', () => {
    let generations = 0;
    fc.assert(
      fc.property(anyCase, ({ type, region, loads }) => {
        const r = run(ec2(type, region), loads);
        if (!r.ok) return;
        const { changes, monthlySavingUsd } = r.recommendation;
        const to = String(changes[0]!.to);
        const [before, after] = [catalog.ec2(type)!, catalog.ec2(to)!];
        const price = (name: string) => catalog.ec2Hourly(region, name)! * 730;
        expect(changes).toHaveLength(1);
        expect(monthlySavingUsd).toBeGreaterThan(0);
        expect(monthlySavingUsd).toBeCloseTo(price(type) - price(to), 1);
        expect(arm(to)).toBe(arm(type));
        expect(after.localStorage).toBe(false);
        if (after.family === before.family) return;
        generations++;
        expect([after.vcpu, after.memoryGiB]).toEqual([before.vcpu, before.memoryGiB]);
        expect(after.networkGbps!.value).toBeGreaterThanOrEqual(before.networkGbps!.value);
      }),
      { numRuns: 600 },
    );
    expect(generations).toBeGreaterThan(50);
  });

  it('never turns a refusal into a recommendation when load grows', () => {
    const factor = fc.double({ min: 1, max: 3, noNaN: true });
    fc.assert(
      fc.property(anyCase, factor, ({ type, region, loads }, f) => {
        if (run(ec2(type, region), loads).ok) return;
        const heavier = Object.fromEntries(Object.entries(loads).map(([k, v]) => [k, v === null ? null : v * f]));
        expect(run(ec2(type, region), heavier).ok).toBe(false);
      }),
      { numRuns: 400 },
    );
  });

  it('judges the same load on the newer generation to be healthy', () => {
    fc.assert(
      fc.property(anyCase, ({ type, region, loads }) => {
        const r = run(ec2(type, region), loads);
        if (!r.ok || catalog.ec2(type)!.family === catalog.ec2(String(r.recommendation.changes[0]!.to))!.family) return;
        const series = Object.entries({ ...BUSY, ...loads }).flatMap(([metric, v]) =>
          v === null ? [] : [hourly(metric as MetricName, v)],
        );
        const times = { deployedAt: RANGE.from, now: RANGE.to, soakMs: 14 * DAY, deadlineMs: 20 * DAY };
        expect(judge({ guards: r.recommendation.guards, series, ...times }).verdict).toBe('healthy');
      }),
      { numRuns: 400 },
    );
  });
});
