import { expect, it } from 'vitest';
import { type Story, survives } from './crash.js';
import { World } from './world.js';

it.each([
  { opened: false, effect: 'withdrawAttempted' },
  { opened: true, effect: 'transition' },
])(
  'settles an attempt that failed before the change became invalid: opened=$opened',
  { timeout: 120_000 },
  async (example) => {
    const tell = (): Story => {
      const world = new World();
      const ensure = world.forge.ensurePullRequest;
      world.forge.ensurePullRequest = async (request) => {
        world.forge.ensurePullRequest = ensure;
        if (example.opened) await ensure(request);
        throw new Error('timeout');
      };
      let ticks = 0;
      return {
        world,
        act: (state) => {
          if (ticks++ === 0) world.edit('m5.xlarge', 'm5.2xlarge');
          if (state === 'pr_open') world.close(1);
        },
      };
    };
    await survives(tell, [example.effect], ({ world, changes }, where) => {
      // Depending on where it died there may never have been a pull request, but none is lost and nothing stays behind.
      expect(world.prs.length, where).toBeLessThanOrEqual(1);
      expect(
        changes.map(({ state, prNumber }) => [state, prNumber]),
        where,
      ).toEqual(world.prs.map(({ number }) => ['closed', number]));
    });
  },
);
