import { expect, it } from 'vitest';
import { type Story, survives } from './crash.js';
import { World } from './world.js';

it('survives an apply that stops halfway and regresses there', { timeout: 120_000 }, async () => {
  const tell = (): Story => {
    const world = new World({ a: 70, b: 70 }, 'shared');
    world.hot.add('a');
    return {
      world,
      act: () => {
        for (const pr of world.prs) if (pr.state === 'open') world.merge(pr.number);
        world.apply('a');
      },
    };
  };
  await survives(tell, ['saveDeployments'], ({ world, events }, where) => {
    expect(events, where).toEqual(['proposed', 'pr_open', 'merged', 'regressed', 'revert_open', 'reverted']);
    expect(world.prs, where).toHaveLength(2);
    expect(world.machines.get('a')?.type, where).toBe('m5.xlarge');
  });
});
