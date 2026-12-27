import { createHash } from 'node:crypto';
import type { AttributeChange, ManagedResource, Recommendation } from '../core/types.js';
import { totalSaving } from '../core/values.js';

const SECRET_ATTRIBUTE = /password|secret|token|private_key|user_data/i;

/** `address -> wanted values` per resource, sorted. Independent of the current values and the commit. */
export function targets(recommendations: readonly Recommendation[]): string[] {
  return recommendations.map(({ resource, changes }) => target(resource, changes)).sort();
}

/**
 * What people decide on when they turn a recommendation down. Leaves out attributes that are only added, like the IOPS of
 * a gp3 volume: they are derived from the load, so they differ a little from scan to scan. For the same reason, where only
 * figures are replaced the decision is about each attribute and not about its value.
 */
export function decisions(recommendations: readonly Recommendation[]): string[] {
  return recommendations.flatMap(({ resource, changes }) => {
    const replaced = changes.filter(({ from }) => from !== null);
    if (replacesOnlyFigures(changes)) {
      return replaced.map(({ attribute }) => JSON.stringify([resource.address, attribute]));
    }
    return [target(resource, replaced.length > 0 ? replaced : changes)];
  });
}

/** As opposed to a type, which may bring figures along. */
export function replacesOnlyFigures(changes: readonly AttributeChange[]): boolean {
  const replaced = changes.filter(({ from }) => from !== null);
  return replaced.length > 0 && replaced.every(({ to }) => typeof to === 'number');
}

function target({ address }: ManagedResource, changes: readonly AttributeChange[]): string {
  return JSON.stringify([address, ...changes.map(({ attribute, to }) => `${attribute}=${to}`).sort()]);
}

/** Why the change is not worth a review, or null if it is. */
export function tooSmall(recommendations: readonly Recommendation[], minMonthlySavingUsd: number): string | null {
  const total = totalSaving(recommendations);
  if (total >= minMonthlySavingUsd) return null;
  return `Saves about $${total.toFixed(2)} a month, below the configured minimum of $${minMonthlySavingUsd}`;
}

export function changeId(rootDir: string, baseCommit: string, recommendations: readonly Recommendation[]): string {
  const content = JSON.stringify([rootDir, baseCommit, targets(recommendations)]);
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/** Terraform state holds database passwords in plain text. They must not reach our database or API. */
export function withoutSecrets(recommendation: Recommendation): Recommendation {
  const { resource } = recommendation;
  const attributes = Object.fromEntries(
    Object.entries(resource.attributes).filter(([name]) => !SECRET_ATTRIBUTE.test(name)),
  );
  return { ...recommendation, resource: { ...resource, attributes } };
}

/** A field that the lifecycle guarantees to be there by now. */
export function required<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`The stored change has no ${what}`);
  return value;
}
