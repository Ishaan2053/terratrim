import type { ChangeState } from '../core/lifecycle.js';
import type { Deployment, Recommendation } from '../core/types.js';

export interface PlacedResource extends Pick<Recommendation, 'resource' | 'guards'> {
  /**
   * - `target`: has the new size
   * - `missing`: had it, and is probably being replaced
   * - `pending`: never had it
   * - `rolled-back`: had it, and has the original size again
   * - `elsewhere`: someone chose another size
   * - `gone`: does not exist any more
   */
  placement: 'target' | 'missing' | 'pending' | 'rolled-back' | 'elsewhere' | 'gone';
  /** Why it is not at the target. */
  detail: string;
  deployment: Deployment;
}

const MAX_DETAILS = 3;

/** The resources that run at the new size, as far as we know. They are the ones to watch. */
export function deployedOf(places: readonly PlacedResource[]): PlacedResource[] {
  return places.filter(({ placement }) => placement === 'target' || placement === 'missing');
}

/** The same places give the same text, so that a note is only recorded when something changed. */
export function describePlaces(places: readonly PlacedResource[]): string {
  const deployed = deployedOf(places);
  const others = places.filter((place) => !deployed.includes(place));
  if (others.length === 0) return 'The new size is live on every affected resource';
  const details = others.slice(0, MAX_DETAILS).map(({ detail }) => detail);
  if (others.length > MAX_DETAILS) details.push(`and ${others.length - MAX_DETAILS} more`);
  return `The new size is live on ${deployed.length} of ${places.length} resources: ${details.join('; ')}`;
}

/** How a change ends once none of its resources has the new size. */
export function endingOf(places: readonly PlacedResource[]): { state: ChangeState; reason: string } {
  const undone = places.find(({ placement }) => placement === 'rolled-back');
  const other = places.find(({ placement }) => placement === 'elsewhere');
  // Only a rollback says that the size was wrong, and is remembered as such.
  if (undone && !other) return { state: 'reverted', reason: `Rolled back outside Terratrim: ${undone.detail}` };
  const lost = other ?? places.find(({ placement }) => placement === 'gone') ?? places[0];
  return { state: 'superseded', reason: lost?.detail ?? '' };
}
