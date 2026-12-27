import { expect, it } from 'vitest';
import type { ChangeState } from '../../src/core/lifecycle.js';
import { HAPPY, people, type Story, survives } from './crash.js';
import { World } from './world.js';

const TIMEOUT = { timeout: 120_000 };

it('survives an apply that stops halfway and regresses there', TIMEOUT, async () => {
  const tell = (): Story => {
    const world = new World({ a: 70, b: 70 }, true);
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

it('survives a replacement during the watch', TIMEOUT, async () => {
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

it('survives pull requests that are closed, reopened and merged', TIMEOUT, async () => {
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

it.each([
  { opened: false, effect: 'withdrawAttempted' },
  { opened: true, effect: 'transition' },
])('settles an attempt that failed before the change became invalid: opened=$opened', TIMEOUT, async (example) => {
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
});
