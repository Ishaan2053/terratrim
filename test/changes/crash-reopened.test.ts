import { expect, it } from 'vitest';
import type { ChangeState } from '../../src/core/lifecycle.js';
import { type Story, survives } from './crash.js';
import { World } from './world.js';

it('survives pull requests that are closed, reopened and merged', { timeout: 120_000 }, async () => {
  const tell = (): Story => {
    const world = new World();
    world.smallCpu = 99;
    const closed = new Set<number>();
    return {
      world,
      act: (state) => {
        for (const { number, state: now } of world.prs) {
          if (now === 'open' && !closed.has(number)) {
            closed.add(number);
            world.close(number);
          } else if (now === 'closed' && state === (number === 1 ? 'closed' : 'revert_closed')) world.merge(number);
        }
        world.apply();
      },
    };
  };
  const expected: ChangeState[] = ['proposed', 'pr_open', 'closed', 'merged', 'watching'];
  expected.push('regressed', 'revert_open', 'revert_closed', 'reverted');
  await survives(tell, ['transition'], ({ world, events }, where) => {
    expect(events, where).toEqual(expected);
    expect(world.prs, where).toHaveLength(2);
  });
});
