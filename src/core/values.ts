import type { Recommendation } from './types.js';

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
