import { expect, it } from 'vitest';
import { people, type Story, survives } from './crash.js';
import { World } from './world.js';

it('survives two changes on neighbouring lines, of which the second waits', { timeout: 120_000 }, async () => {
  const tell = (): Story => {
    const world = new World({ a: 90, b: 70 }, 'map');
    // Merging throws on a conflict, which is what two pull requests at once would lead to.
    return { world, act: () => people(world) };
  };
  await survives(tell, ['note', 'replan'], ({ world, changes }, where) => {
    expect(
      changes.map(({ state }) => state),
      where,
    ).toEqual(['verified', 'verified']);
    expect(
      world.prs.map(({ request }) => request.branch),
      where,
    ).toEqual(changes.map(({ id }) => `terratrim/${id}`));
    expect(
      [...world.machines.values()].map(({ type }) => type),
      where,
    ).toEqual(['m5.large', 'm5.large']);
  });
});
