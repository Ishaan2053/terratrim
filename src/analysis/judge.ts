import { HOUR_MS, MINUTE_MS } from '../core/time.js';
import type { DataPoint, Guard, Series } from '../core/types.js';

export interface JudgeInput {
  guards: Guard[];
  series: Series[];
  deployedAt: number;
  now: number;
  soakMs: number;
  deadlineMs: number;
}

export interface Judgement {
  verdict: 'healthy' | 'regressed' | 'waiting' | 'inconclusive';
  reason: string;
}

/** Boot, cache warm-up and failover make the first minutes unrepresentative. */
const SETTLE_MS = 15 * MINUTE_MS;
/** A shortened watch must not spend most of its time settling. */
const MAX_SETTLE_SHARE = 0.25;
/** Counted up to the newest datapoint, because later ones can still be on their way from CloudWatch. */
const MIN_COVERAGE = 0.95;
/** Room for a restart. For as long as a longer gap lasted nobody knows how the resource was, so the watch begins again. */
const MAX_GAP_MS = HOUR_MS;
/** Data that stopped arriving may mean the resource died, so older coverage does not count as healthy. */
const FRESH_PERIODS = 3;
const MIN_FRESH_MS = 15 * MINUTE_MS;
/** Allows timestamp jitter, but not one missing datapoint. */
const MAX_STEP_PERIODS = 1.5;

/** Injected as a value, so that workflow tests can script the outcome of a watch. */
export const JUDGE = Symbol('Judge');
export type Judge = (input: JudgeInput) => Judgement;

export function judge(input: JudgeInput): Judgement {
  const { guards, now, deployedAt, soakMs, deadlineMs } = input;
  const start = deployedAt + Math.min(SETTLE_MS, soakMs * MAX_SETTLE_SHARE);
  const checks = guards.map((guard) => check(guard, input.series, start, now));

  // Checked first and at any age: known harm outranks every question about timing or completeness.
  for (const { guard, longestBreach, worst } of checks) {
    if (longestBreach >= guard.sustainedPoints) {
      return {
        verdict: 'regressed',
        reason: `${guard.metric} stayed ${guard.breachWhen} ${format(guard.threshold)} for ${longestBreach} consecutive datapoints (worst ${format(worst)})`,
      };
    }
  }

  const blocker = findBlocker(checks, deployedAt, now, soakMs);
  if (blocker === null) {
    return { verdict: 'healthy', reason: 'Every required metric stayed within its limit for the whole watch period' };
  }
  return { verdict: now - deployedAt >= deadlineMs ? 'inconclusive' : 'waiting', reason: blocker };
}

interface Check {
  guard: Guard;
  problem: string | null;
  /** The last one that was too long to look past. */
  gap: Gap | null;
  longestBreach: number;
  endsInBreach: boolean;
  worst: number;
}

interface Gap {
  lengthMs: number;
  end: number;
}

function check(guard: Guard, allSeries: Series[], start: number, now: number): Check {
  const series = allSeries.find((s) => s.metric === guard.metric);
  const periodMs = (series?.periodSeconds ?? 0) * 1000;
  const points =
    periodMs > 0
      ? // A period still in progress can hide its worst value.
        (series?.points ?? []).filter((p) => p.t >= start && p.t + periodMs <= now && Number.isFinite(p.v))
      : [];

  let run = 0;
  let longestBreach = 0;
  let worst = guard.threshold;
  let previous: DataPoint | undefined;
  for (const point of points) {
    if (previous && point.t - previous.t > periodMs * MAX_STEP_PERIODS) run = 0;
    const breached = guard.breachWhen === 'above' ? point.v > guard.threshold : point.v < guard.threshold;
    run = breached ? run + 1 : 0;
    longestBreach = Math.max(longestBreach, run);
    worst = guard.breachWhen === 'above' ? Math.max(worst, point.v) : Math.min(worst, point.v);
    previous = point;
  }

  const gap = lastLongGap(points, periodMs, start);
  return {
    guard,
    problem: dataProblem(guard, points, periodMs, gap?.end ?? start, now),
    gap,
    longestBreach,
    endsInBreach: run > 0,
    worst,
  };
}

function dataProblem(guard: Guard, points: DataPoint[], periodMs: number, start: number, now: number): string | null {
  const last = points.at(-1);
  if (!last) return `No ${guard.metric} data since deployment`;
  const count = points.filter(({ t }) => t >= start).length;
  const possible = Math.floor((last.t + periodMs - start) / periodMs);
  const needed = Math.max(guard.sustainedPoints, Math.ceil(possible * MIN_COVERAGE));
  if (count < needed) return `Only ${count} of ${needed} needed ${guard.metric} datapoints`;
  if (now - (last.t + periodMs) > Math.max(FRESH_PERIODS * periodMs, MIN_FRESH_MS)) {
    return `${guard.metric} data stopped arriving`;
  }
  return null;
}

function lastLongGap(points: DataPoint[], periodMs: number, start: number): Gap | null {
  let found: Gap | null = null;
  let covered = start;
  for (const { t } of points) {
    if (t - covered > MAX_GAP_MS) found = { lengthMs: t - covered, end: t };
    covered = t + periodMs;
  }
  return found;
}

function findBlocker(checks: Check[], deployedAt: number, now: number, soakMs: number): string | null {
  const required = checks.filter((c) => c.guard.required);
  if (required.length === 0) return 'No required metric to verify the change with';
  const problem = required.find((c) => c.problem !== null)?.problem;
  if (problem) return problem;
  const interrupted = required.find(({ gap }) => gap && now - gap.end < soakMs);
  if (interrupted?.gap) {
    const { lengthMs, end } = interrupted.gap;
    const hours = format(lengthMs / HOUR_MS);
    return `${interrupted.guard.metric} was missing for ${hours} hours until ${new Date(end).toISOString()}, so the watch began again`;
  }
  if (now - deployedAt < soakMs) return 'The watch period has not finished';
  const pending = checks.find((c) => c.endsInBreach);
  return pending ? `${pending.guard.metric} is past its limit, but not yet for long enough to call` : null;
}

function format(value: number): string {
  return String(Number(value.toPrecision(4)));
}
