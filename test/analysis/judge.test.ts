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

  describe('with an hour-long hole or more', () => {
    const DAY = 24 * 60 * MIN;
    const soak = { soakMs: 7 * DAY, deadlineMs: 14 * DAY };
    /** Data for the whole watch, apart from `hours` that begin after two days, or at the start. */
    const holed = (hours: number, after = 2 * DAY) =>
      values(steady((14 * DAY) / PERIOD)).filter(
        ({ t }) => t < SETTLED + after || t >= SETTLED + after + hours * 60 * MIN,
      );
    const at = (points: DataPoint[], days: number) =>
      judge({
        guards: [cpu],
        series: [series(points.filter(({ t }) => t + PERIOD <= DEPLOYED + days * DAY))],
        deployedAt: DEPLOYED,
        now: DEPLOYED + days * DAY,
        ...soak,
      });

    it('looks past an hour, which a restart can take', () => {
      expect(at(holed(1), 7).verdict).toBe('healthy');
    });

    it('starts the watch again after a longer one, and says which data was missing', () => {
      const waiting = at(holed(30), 7);
      expect(waiting.verdict).toBe('waiting');
      expect(waiting.reason).toContain('cpu_percent was missing for 30 hours until');
      expect(at(holed(30), 10).verdict).toBe('waiting');
      expect(at(holed(30), 10.5).verdict).toBe('healthy');
    });

    it('counts a hole at the start', () => {
      expect(at(holed(30, 0), 7).verdict).toBe('waiting');
      expect(at(holed(30, 0), 8.5).verdict).toBe('healthy');
    });

    it('is inconclusive when no whole watch fits before the deadline', () => {
      expect(at(holed(30, 7 * DAY - 60 * MIN), 14).verdict).toBe('inconclusive');
    });
  });

  it('needs 95% of the data, not counting what may still be on its way', () => {
    const missing = (count: number) => values(steady(FULL).map((v, i) => (i % 9 === 1 && i / 9 < count ? null : v)));
    expect(run(missing(2))).toBe('healthy');
    expect(run(missing(3))).toBe('waiting');
    expect(run(values(steady(FULL - 3)))).toBe('healthy');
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
