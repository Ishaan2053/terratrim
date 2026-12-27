import { describe, expect, it } from 'vitest';
import { type JudgeInput, judge } from '../../src/analysis/judge.js';
import type { DataPoint, Guard, Series } from '../../src/core/types.js';

const MIN = 60_000;
const PERIOD = 5 * MIN;
const DEPLOYED = 1_800_000_000_000;
const SOAK = 240 * MIN;
const SETTLED = DEPLOYED + 15 * MIN;

const cpu: Guard = { metric: 'cpu_percent', breachWhen: 'above', threshold: 80, sustainedPoints: 3, required: true };

/** One value per period from the end of settling; null leaves a gap. */
const values = (list: (number | null)[], from = SETTLED): DataPoint[] =>
  list.flatMap((v, i) => (v === null ? [] : [{ t: from + i * PERIOD, v }]));
const steady = (count: number, v = 40): number[] => Array(count).fill(v);
const series = (points: DataPoint[], metric: Series['metric'] = 'cpu_percent'): Series => ({
  metric,
  periodSeconds: 300,
  points,
});
const run = (points: DataPoint[], more: Partial<JudgeInput> = {}) =>
  judge({
    guards: [cpu],
    series: [series(points)],
    deployedAt: DEPLOYED,
    now: DEPLOYED + SOAK,
    soakMs: SOAK,
    deadlineMs: 2 * SOAK,
    ...more,
  }).verdict;

const FULL = (SOAK - 15 * MIN) / PERIOD;

describe('judge', () => {
  it('is healthy exactly at the end of the soak and not a millisecond earlier', () => {
    expect(run(values(steady(FULL)))).toBe('healthy');
    expect(run(values(steady(FULL)), { now: DEPLOYED + SOAK - 1 })).toBe('waiting');
  });

  it('needs the full number of consecutive breaches', () => {
    expect(run(values([90, 90, ...steady(FULL - 2)]))).toBe('healthy');
    expect(run(values([90, 90, 40, 90, 90, ...steady(FULL - 5)]))).toBe('healthy');
    expect(run(values([90, 90, 90, ...steady(FULL - 3)]))).toBe('regressed');
  });

  it('does not count a value equal to the threshold as a breach', () => {
    expect(run(values(steady(FULL, 80)))).toBe('healthy');
  });

  it('does not join breaches across a gap', () => {
    expect(run(values([90, 90, null, 90, ...steady(FULL - 4)]))).toBe('healthy');
    expect(run(values([90, Number.NaN, 90, 90, ...steady(FULL - 4)]))).toBe('healthy');
  });

  it('reports a regression before the soak ends, and after the deadline', () => {
    const bad = values([90, 90, 90]);
    expect(run(bad, { now: SETTLED + 3 * PERIOD })).toBe('regressed');
    expect(run(bad, { now: DEPLOYED + 5 * SOAK })).toBe('regressed');
  });

  it('ignores breaches from before deployment and while settling', () => {
    const early = values(steady(33, 99), SETTLED - 33 * PERIOD);
    expect(run([...early, ...values(steady(FULL))])).toBe('healthy');
    // Two settled breaches must not be completed by an unsettled one.
    expect(run([...early, ...values([90, 90, ...steady(FULL - 2)])])).toBe('healthy');
  });

  it('ignores periods that have not finished', () => {
    const points = values([90, 90, 90]);
    expect(run(points, { now: SETTLED + 3 * PERIOD - 1 })).toBe('waiting');
  });

  it('detects breaches below a threshold', () => {
    const low: Guard = { ...cpu, metric: 'freeable_memory_bytes', breachWhen: 'below', threshold: 100 };
    const verdict = (v: number) =>
      run([], { guards: [low], series: [series(values(steady(FULL, v)), 'freeable_memory_bytes')] });
    expect(verdict(99)).toBe('regressed');
    expect(verdict(100)).toBe('healthy');
  });

  it.each([
    ['no series', []],
    ['an empty series', [series([])]],
    ['only another metric', [series(values(steady(FULL)), 'db_connections')]],
    ['too many gaps', [series(values(steady(FULL).map((v, i) => (i % 2 ? v : null))))]],
    ['data that stopped', [series(values(steady(FULL - 5)))]],
  ])('never reads %s as healthy', (_name, data) => {
    const at = (age: number) => run([], { series: data, now: DEPLOYED + age });
    expect(at(SOAK)).toBe('waiting');
    expect(at(2 * SOAK - 1)).toBe('waiting');
    expect(at(2 * SOAK)).toBe('inconclusive');
  });

  it('needs data for every required guard but not for optional ones', () => {
    const latency: Guard = { ...cpu, metric: 'read_latency_seconds', threshold: 1 };
    const points = values(steady(FULL));
    expect(run(points, { guards: [cpu, latency] })).toBe('waiting');
    expect(run(points, { guards: [cpu, { ...latency, required: false }] })).toBe('healthy');
  });

  it('lets an optional guard report a regression', () => {
    const network: Guard = { ...cpu, metric: 'network_bytes_per_second', threshold: 1, required: false };
    const data = [series(values(steady(FULL))), series(values([5, 5, 5]), 'network_bytes_per_second')];
    expect(run([], { guards: [cpu, network], series: data })).toBe('regressed');
  });

  it('waits when a possible regression is still building up', () => {
    const points = values([...steady(FULL - 2), 90, 90]);
    expect(run(points)).toBe('waiting');
    expect(run(points, { deadlineMs: SOAK })).toBe('inconclusive');
  });

  it('cannot verify a change that has nothing to check', () => {
    expect(run(values(steady(FULL)), { guards: [] })).toBe('waiting');
  });

  it('is healthy rather than inconclusive when complete data arrives at the deadline', () => {
    expect(run(values(steady(FULL)), { deadlineMs: SOAK })).toBe('healthy');
  });

  it('shortens settling for a short watch', () => {
    const soakMs = 40 * MIN;
    const points = values(steady(6), DEPLOYED + 10 * MIN);
    expect(run(points, { soakMs, now: DEPLOYED + soakMs })).toBe('healthy');
  });
});
