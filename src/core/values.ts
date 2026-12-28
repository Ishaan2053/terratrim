import type { Recommendation, TraceHop } from './types.js';

/** Unrounded, so that sums do not collect rounding errors. */
export function totalSaving(recommendations: readonly Recommendation[]): number {
  return recommendations.reduce((sum, item) => sum + item.monthlySavingUsd, 0);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function toCents(usd: number): number {
  return Math.round(usd * 100) / 100;
}

export function usd(amount: number): string {
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** For errors whose message may quote a secret or the input. */
export function codeOf(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  return 'code' in error && typeof error.code === 'string' ? error.code : error.name;
}

/** Several trails as one list. `splitTrail` undoes it. */
export function joinTrails(trails: readonly TraceHop[][]): TraceHop[] {
  return trails.flatMap((trail, i) => trail.map((hop, j) => (i > 0 && j === 0 ? { ...hop, start: true } : hop)));
}

export function splitTrail(trail: readonly TraceHop[]): TraceHop[][] {
  const trails: TraceHop[][] = [];
  for (const hop of trail) {
    if (hop.start || trails.length === 0) trails.push([]);
    trails.at(-1)!.push(hop);
  }
  return trails;
}

/** From the attribute to the literal, on one line. */
export function trailText(trail: readonly TraceHop[]): string {
  return trail.map(({ file, line, description }) => `${description} (${file}:${line})`).join(' <- ');
}
