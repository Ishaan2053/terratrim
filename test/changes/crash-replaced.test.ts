import { expect, it } from 'vitest';
import { HAPPY, people, type Story, survives } from './crash.js';
import { World } from './world.js';

it('survives a replacement during the watch', { timeout: 120_000 }, async () => {
  const tell = (): Story => {
    const world = new World();
    let away: { id: string; type: string; saving: number } | undefined;
    let replaced = false;
    return {
      world,
      act: (state) => {
        if (away) {
          world.machines.set('web', { ...away, id: 'i-new' });
          away = undefined;
          replaced = true;
        } else if (state === 'watching' && !replaced) {
          away = world.machines.get('web');
          world.machines.clear();
        } else people(world);
      },
    };
  };
  await survives(tell, ['saveDeployments'], ({ world, changes, events }, where) => {
    expect(events, where).toEqual(HAPPY);
    expect(changes, where).toHaveLength(1);
    expect(world.prs, where).toHaveLength(1);
  });
});
