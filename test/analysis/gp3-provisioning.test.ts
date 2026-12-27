import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { judge } from '../../src/analysis/judge.js';
import type { ManagedResource, MetricName, Recommendation, Series } from '../../src/core/types.js';
import { createAnalysis } from '../support/analysis.js';
import { catalog, DAY, EBS_PRICES, hourly, RANGE, resource } from './fixtures.js';

const analysis = await createAnalysis(catalog);

interface Load {
  iops: number;
  mibps: number;
}
/** Averages hide what happens within the period, so the busiest minute is at least as high. */
const series = (rest: Load, first: Load[] = [], burst = 1): Series[] => {
  const of = (metric: MetricName, pick: (load: Load) => number) => hourly(metric, pick(rest), first.map(pick));
  return [
    of('volume_iops', ({ iops }) => iops / burst),
    of('volume_throughput_mibps', ({ mibps }) => mibps / burst),
    of('volume_peak_iops', ({ iops }) => iops),
    of('volume_peak_throughput_mibps', ({ mibps }) => mibps),
  ];
};
const gp3 = (iops: unknown, throughput: unknown, more: Record<string, unknown> = {}) =>
  resource('ebs', { type: 'gp3', size: 500, iops, throughput, ...more });
const gp2 = resource('ebs', { type: 'gp2', size: 500, iops: 1500 });
const root = (volume: ManagedResource): ManagedResource => ({ ...volume, type: 'aws_instance' });

const evaluate = (it: ManagedResource, data: Series[]) =>
  analysis.evaluate({ resource: it, tags: {}, series: data, range: RANGE });
function accepted(it: ManagedResource, iops: number, mibps: number): Recommendation {
  const result = evaluate(it, series({ iops, mibps }));
  if (!result.ok) throw new Error(`refused: ${result.refusal.code} ${result.refusal.detail}`);
  return result.recommendation;
}
function refused(it: ManagedResource, data = series({ iops: 500, mibps: 20 })) {
  const result = evaluate(it, data);
  if (result.ok) throw new Error('expected a refusal');
  return result.refusal;
}
const steps = (r: Recommendation) => r.changes.map((c) => [c.attribute, c.from, c.to]);
const limits = (r: Recommendation) => r.guards.map((g) => [g.metric, g.breachWhen, g.threshold]);

describe('gp3 provisioning', () => {
  it('returns to the baseline and never goes below it', () => {
    const r = accepted(gp3(6000, 500), 500, 20);
    expect(steps(r)).toEqual([
      ['iops', 6000, 3000],
      ['throughput', 500, 125],
    ]);
    expect(r.monthlySavingUsd).toBe(3000 * 0.005 + 375 * 0.04);
  });

  it.each([
    ['gp2', gp2],
    ['gp3', gp3(6000, 500)],
  ])('warns for %s that bursts are averaged, and that a revert may have to wait', (_, volume) => {
    const caveats = accepted(volume, 500, 20).caveats.join('\n');
    expect(caveats).toContain('averages over the busiest minute');
    expect(caveats).toContain('at most four times in 24 hours');
  });

  it('keeps 20% above the observed peak', () => {
    expect(steps(accepted(gp3(10_000, 500), 5000, 200))).toEqual([
      ['iops', 10_000, 6000],
      ['throughput', 500, 240],
    ]);
  });

  it('changes only what is lower', () => {
    expect(steps(accepted(gp3(6000, 125), 500, 20))).toEqual([['iops', 6000, 3000]]);
    expect(steps(accepted(gp3(3000, 500), 500, 20))).toEqual([['throughput', 500, 125]]);
    expect(steps(accepted(gp3(6000, 500), 5900, 20))).toEqual([['throughput', 500, 125]]);
  });

  it('keeps 4 IOPS for each MiB/s', () => {
    expect(steps(accepted(gp3(10_000, 1000), 500, 900))).toEqual([['iops', 10_000, 4000]]);
    expect(steps(accepted(gp3(10_000, 1500), 500, 1000))).toEqual([
      ['iops', 10_000, 4800],
      ['throughput', 1500, 1200],
    ]);
  });

  it('refuses when nothing can be lowered, and never raises anything', () => {
    expect(refused(gp3(3000, 125))).toMatchObject({ code: 'already-right-sized' });
    expect(refused(gp3(6000, 125), series({ iops: 5500, mibps: 20 })).code).toBe('already-right-sized');
    // Metrics can come out slightly above what is provisioned.
    expect(refused(gp3(6000, 250), series({ iops: 6100, mibps: 260 })).code).toBe('already-right-sized');
  });

  it('follows the busiest minute, not the average that hides it', () => {
    const result = evaluate(gp3(10_000, 125), series({ iops: 7500, mibps: 20 }, [], 5));
    expect(result.ok && steps(result.recommendation)).toEqual([['iops', 10_000, 9000]]);
  });

  it('refuses without the busiest minute, because neither the evidence nor the watch would show throttling', () => {
    const averages = series({ iops: 500, mibps: 20 }).slice(0, 2);
    expect(refused(gp3(6000, 500), averages)).toMatchObject({
      code: 'insufficient-data',
      detail: expect.stringContaining('busiest minute'),
    });
    expect(refused(gp3(6000, 500), series({ iops: 500, mibps: 20 }).slice(0, 3)).code).toBe('insufficient-data');
  });

  it('watches each lowered limit where throttling shows, and only data for the other', () => {
    expect(limits(accepted(gp3(6000, 500), 500, 20))).toEqual([
      ['volume_peak_iops', 'above', 2850],
      ['volume_peak_throughput_mibps', 'above', 118.75],
    ]);
    expect(limits(accepted(gp3(6000, 125), 500, 20))).toEqual([
      ['volume_peak_iops', 'above', 2850],
      ['volume_peak_throughput_mibps', 'below', 0],
    ]);
  });

  it('needs to know what is provisioned now', () => {
    expect(refused(gp3(undefined, 125)).code).toBe('unknown-type');
    expect(refused(gp3(6000, null)).code).toBe('unknown-type');
    expect(refused(gp3(6000, 0)).code).toBe('unknown-type');
    expect(refused(gp3(6000, 125, { size: null })).code).toBe('unknown-type');
  });

  it('knows no price for other regions and Outposts', () => {
    expect(refused({ ...gp3(6000, 500), region: 'xx-1' }).code).toBe('no-saving');
    expect(refused(gp3(6000, 500, { outpost_arn: 'arn:x' })).code).toBe('no-saving');
  });

  it('treats a root volume alike, unless the provider would leave out a throughput that has to stay', () => {
    expect(steps(accepted(root(gp3(6000, 500)), 500, 20))).toHaveLength(2);
    expect(steps(accepted(root(gp3(6000, 125)), 500, 20))).toEqual([['iops', 6000, 3000]]);
    expect(steps(accepted(root(gp3(6000, 500)), 5900, 20))).toEqual([['throughput', 500, 125]]);
    expect(refused(root(gp3(6000, 250)), series({ iops: 500, mibps: 240 })).detail).toContain('250 MiB/s');
    expect(steps(accepted(gp3(6000, 250), 500, 240))).toEqual([['iops', 6000, 3000]]);
  });

  it('gives the reason of the rule that is made for the type', () => {
    expect(refused(gp3(3000, 125)).detail).toContain('3000 IOPS');
    expect(refused(resource('ebs', { type: 'gp2', size: Number.NaN })).detail).toContain('size');
    expect(refused(resource('ebs', { type: 'io2', size: 100 }))).toMatchObject({
      code: 'already-right-sized',
      detail: 'Volume type is io2, not gp2',
    });
  });
});

describe('properties of gp3 provisioning', () => {
  const RUNS = { numRuns: 500 };
  const some = (max: number) =>
    fc.oneof(fc.double({ min: 0, max: max / 4, noNaN: true }), fc.double({ min: 0, max, noNaN: true }));
  /** Provisioned as AWS allows it, and a load that at times reaches it. */
  const volume = fc
    .record({
      size: fc.integer({ min: 40, max: 16_384 }),
      iops: fc.oneof(fc.constant(3000), fc.integer({ min: 3000, max: 20_000 })),
      share: fc.oneof(fc.constant(0), fc.double({ min: 0, max: 1, noNaN: true })),
      atRoot: fc.boolean(),
    })
    .chain(({ size, iops, share, atRoot }) => {
      const throughput = Math.floor(125 + share * (Math.min(2000, iops * 0.25) - 125));
      const load = fc.record({ iops: some(iops), mibps: some(throughput) });
      const volume = gp3(iops, throughput, { size });
      return fc.record({
        volume: fc.constant(atRoot ? root(volume) : volume),
        iops: fc.constant(iops),
        throughput: fc.constant(throughput),
        rest: load,
        first: fc.oneof(
          fc.array(load, { maxLength: 6 }),
          load.map((l) => [l, l, l]),
        ),
        burst: fc.double({ min: 1, max: 5, noNaN: true }),
      });
    });
  type Case = typeof volume extends fc.Arbitrary<infer T> ? T : never;
  const run = ({ volume, rest, first, burst }: Case) => evaluate(volume, series(rest, first, burst));
  const after = ({ iops, throughput }: Case, { changes }: Recommendation) => {
    const to = (name: string) => changes.find(({ attribute }) => attribute === name)?.to;
    return { iops: Number(to('iops') ?? iops), throughput: Number(to('throughput') ?? throughput) };
  };
  const verdict = ({ guards }: Recommendation, data: Series[]) =>
    judge({
      guards,
      series: data,
      deployedAt: RANGE.from,
      now: RANGE.to,
      soakMs: 14 * DAY,
      deadlineMs: 20 * DAY,
    }).verdict;
  const check = (holds: (c: Case, r: Recommendation) => void) =>
    fc.assert(
      fc.property(volume, (c) => {
        const result = run(c);
        if (result.ok) holds(c, result.recommendation);
      }),
      RUNS,
    );

  it('generates enough recommendations and refusals to mean something', async () => {
    const ok = (await fc.sample(volume, { numRuns: 400, seed: 1 })).filter((c) => run(c).ok).length;
    expect(ok).toBeGreaterThan(80);
    expect(ok).toBeLessThan(360);
  });

  it('only lowers, covers the peak and stays within the limits of AWS', async () => {
    await check((c, r) => {
      const next = after(c, r);
      const loads = [c.rest, ...c.first];
      expect(next.iops).toBeGreaterThanOrEqual(Math.max(3000, ...loads.map(({ iops }) => iops)));
      expect(next.throughput).toBeGreaterThanOrEqual(Math.max(125, ...loads.map(({ mibps }) => mibps)));
      expect(next.throughput).toBeLessThanOrEqual(next.iops * 0.25);
      expect(r.changes.length).toBeGreaterThan(0);
      for (const { from, to } of r.changes) expect(Number(to)).toBeLessThan(Number(from));
    });
  });

  it('saves exactly what is no longer provisioned', async () => {
    await check((c, r) => {
      const next = after(c, r);
      const saved =
        (c.iops - next.iops) * EBS_PRICES.gp3IopsMonth +
        (c.throughput - next.throughput) * EBS_PRICES.gp3ThroughputMonth;
      expect(r.monthlySavingUsd).toBeGreaterThan(0);
      expect(r.monthlySavingUsd).toBeCloseTo(saved, 1);
    });
  });

  it('never turns a refusal into a recommendation when load grows', async () => {
    const factor = fc.double({ min: 1, max: 3, noNaN: true });
    await fc.assert(
      fc.property(volume, factor, factor, (c, f, g) => {
        if (run(c).ok) return;
        const heavier = ({ iops, mibps }: Load) => ({ iops: iops * f, mibps: mibps * g });
        expect(run({ ...c, rest: heavier(c.rest), first: c.first.map(heavier) }).ok).toBe(false);
      }),
      RUNS,
    );
  });

  it('finds the same load healthy, and a load that is held at a lowered limit harmful', async () => {
    await check((c, r) => {
      expect(verdict(r, series(c.rest, c.first, c.burst))).toBe('healthy');
      const next = after(c, r);
      for (const { attribute } of r.changes) {
        // Not in the first minutes, which the watch leaves out.
        const held = { ...c.rest, ...(attribute === 'iops' ? { iops: next.iops } : { mibps: next.throughput }) };
        expect(verdict(r, series(c.rest, [c.rest, held, held, held], c.burst))).toBe('regressed');
      }
    });
  });
});
