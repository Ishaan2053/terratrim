import { createHash } from 'node:crypto';
import type { Recommendation } from '../core/types.js';

const SECRET_ATTRIBUTE = /password|secret|token|private_key|user_data/i;

/** `address -> wanted values` per resource, sorted. Independent of the current values and the commit. */
export function targets(recommendations: readonly Recommendation[]): string[] {
  return recommendations
    .map(({ resource, changes }) =>
      JSON.stringify([resource.address, ...changes.map(({ attribute, to }) => `${attribute}=${to}`).sort()]),
    )
    .sort();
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
