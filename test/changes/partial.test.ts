import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowOptions } from '../../src/changes/changes.module-definition.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import type { Workflow } from '../support/workflow.js';
import { config, HOUR, World, workflowFor } from './world.js';

let store: SqliteChangeStore;
let world: World;
let workflow: Workflow;
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
});
afterEach(() => store.close());

const only = () => {
  const [change, ...others] = store.list();
  expect(others).toEqual([]);
  return change!;
};
const tick = async (hours: number) => {
  for (let hour = 0; hour < hours; hour++) {
    world.now += HOUR;
    await workflow.advance();
  }
};
const remove = (name: string) => world.machines.delete(name);

/** One change for machines a and b, merged but applied nowhere. */
async function merged(overrides: Partial<WorkflowOptions> = {}): Promise<void> {
  world = new World({ a: 70, b: 70 }, 'shared');
  workflow = await workflowFor(world, store, overrides);
  await workflow.scan();
  await workflow.advance();
  world.merge(1);
  await workflow.advance();
  expect(only()).toMatchObject({ state: 'merged', plan: { affected: ['aws_instance.a', 'aws_instance.b'] } });
}

async function watching(): Promise<void> {
  await merged();
  world.apply();
  await workflow.advance();
  expect(only().state).toBe('watching');
}

describe('an apply that reached only some resources', () => {
  it('reverts when one of them regresses, without waiting for the others', async () => {
    await merged();
    world.hot.add('a');
    world.apply('a');
    await tick(1);
    const deployedAt = world.now;
    expect(only().state).toBe('merged');
    expect(only().reason).toBe(
      'The new size is live on 1 of 2 resources: aws_instance.b has instance_type m5.xlarge, expected m5.large',
    );
    await tick(6);
    expect(only()).toMatchObject({ state: 'revert_open', deployedAt });
    expect(world.prs[1]!.request.body).toContain('aws\\_instance.a: CPU high');
  });

  it('is watched from the deadline on for the resources that have it, and says which do not', async () => {
    await merged();
    world.apply('a');
    // Its own watch would be over by then, so keep it undecided.
    world.metricsFail.add('a');
    world.now += config.deployDeadlineMs - 10 * HOUR;
    await workflow.advance();
    await tick(10);
    expect(only().state).toBe('watching');
    expect(only().reason).toContain('1 of 2 resources: aws_instance.b has instance_type m5.xlarge');
    world.metricsFail.clear();
    await tick(24);
    expect(only().state).toBe('verified');
    expect(only().reason).toContain('aws_instance.b has instance_type m5.xlarge');
  });

  it('gives a resource that follows later a whole watch of its own', async () => {
    await merged();
    world.apply('a');
    await tick(20);
    world.apply();
    await tick(20);
    expect(only().state).toBe('watching');
    await tick(5);
    expect(only().state).toBe('verified');
  });

  it('is stalled only if nothing was deployed', async () => {
    await merged();
    await tick(config.deployDeadlineMs / HOUR);
    expect(only().state).toBe('stalled');
  });
});

describe('losing one resource of a shared change', () => {
  it('keeps watching the other', async () => {
    await watching();
    remove('b');
    await tick(10);
    expect(only().state).toBe('watching');
    expect(only().reason).toContain('live on 1 of 2 resources: aws_instance.b no longer exists');
    world.hot.add('a');
    await tick(6);
    expect(only().state).toBe('revert_open');
  });

  it('keeps waiting for the other to be deployed', async () => {
    await merged();
    world.machines.get('b')!.type = 'c5.large';
    await tick(2);
    expect(only().state).toBe('merged');
    world.apply('a');
    await tick(1);
    expect(only().state).toBe('watching');
  });

  it('is superseded once none is left', async () => {
    await watching();
    world.machines.get('a')!.type = 'c5.large';
    await tick(1);
    expect(only().state).toBe('watching');
    remove('b');
    await tick(7);
    expect(only().state).toBe('superseded');
  });

  it('reports a regression even if the metrics of the other cannot be read', async () => {
    await watching();
    world.metricsFail.add('a');
    world.hot.add('b');
    await tick(3);
    expect(only().state).toBe('regressed');
  });

  it('still asks for a manual revert while one resource runs at the small size', async () => {
    await watching();
    world.hot.add('a');
    world.machines.get('b')!.type = 'c5.large';
    await tick(3);
    expect(only().state).toBe('regressed');
    world.edit('size = "m5.large"', 'size = "m5.2xlarge"');
    await tick(1);
    expect(only()).toMatchObject({ state: 'regressed', reason: expect.stringContaining('reverted by hand') });
  });
});

describe('replacing an instance during the watch', () => {
  /** The old instance is gone. State lists it, lists nothing, or lists the new one. */
  const replacing = async (state: 'old' | 'nothing') => {
    world = new World();
    workflow = await workflowFor(world, store);
    await workflow.scan();
    await workflow.advance();
    world.merge(1);
    await workflow.advance();
    world.apply();
    await tick(12);
    const load = world.inventory.load;
    const before = await load();
    const machine = world.machines.get('web')!;
    world.machines.clear();
    world.inventory.load = async () => (state === 'old' ? before : []);
    await tick(2);
    expect(only().state).toBe('watching');
    world.inventory.load = load;
    world.machines.set('web', { ...machine, id: 'i-new' });
  };

  it.each(['old', 'nothing'] as const)('follows the new one although state listed %s meanwhile', async (state) => {
    await replacing(state);
    world.hot.add('web');
    await tick(6);
    expect(only().state).toBe('revert_open');
  });

  it('judges the new one only from when it appeared, with a whole watch', async () => {
    await replacing('old');
    const ranges = new Set<number>();
    const metrics = world.cloud.metrics;
    world.cloud.metrics = (resource, names, range, period) => {
      ranges.add(range.from);
      return metrics(resource, names, range, period);
    };
    await tick(1);
    const appeared = world.now;
    await tick(23);
    expect(only().state).toBe('watching');
    expect([...ranges]).toEqual([appeared]);
    await tick(1);
    expect(only().state).toBe('verified');
  });

  it('gives up on a resource that stays away', async () => {
    await watching();
    world.machines.clear();
    await tick(5);
    expect(only().state).toBe('watching');
    await tick(3);
    expect(only().state).toBe('superseded');
  });

  it('gives up at the deadline on a resource that state never stops listing', async () => {
    await watching();
    const listed = await world.inventory.load();
    world.inventory.load = async () => listed;
    world.machines.clear();
    await tick(24);
    expect(only().state).toBe('watching');
    await tick(48);
    expect(only().state).toBe('superseded');
  });
});

describe('a rollback by hand', () => {
  it('is remembered, so the same size is not proposed again', async () => {
    await watching();
    world.edit('size = "m5.large"', 'size = "m5.xlarge"');
    world.apply();
    await tick(1);
    expect(only()).toMatchObject({ state: 'reverted', reason: expect.stringContaining('outside Terratrim') });
    await workflow.scan();
    expect(only().state).toBe('reverted');
    expect(world.prs).toHaveLength(1);
  });

  it('of one resource leaves the other watched', async () => {
    await watching();
    world.machines.get('b')!.type = 'm5.xlarge';
    await tick(1);
    expect(only().state).toBe('watching');
    world.machines.get('a')!.type = 'm5.xlarge';
    await tick(1);
    expect(only().state).toBe('reverted');
  });

  it.each(['verified', 'inconclusive'] as const)(
    'of one resource is remembered when the change ends as %s',
    async (end) => {
      await watching();
      world.machines.get('b')!.type = 'm5.xlarge';
      await tick(1);
      if (end === 'inconclusive') world.cloud.metrics = async () => [];
      await tick(72);
      expect(only().state).toBe(end);
      const own = (size: string) => `"b" {\n  ami           = "ami-1"\n  instance_type = ${size}`;
      world.edit(own('local.size'), own('"m5.xlarge"'));
      await workflow.scan();
      expect(store.list()).toHaveLength(1);
    },
  );

  it('of one resource is forgotten once it has the new size again', async () => {
    await watching();
    world.machines.get('b')!.type = 'm5.xlarge';
    await tick(1);
    world.apply();
    await tick(30);
    expect(only().state).toBe('verified');
    world.machines.get('b')!.type = 'm5.xlarge';
    world.edit('size = "m5.large"', 'size = "m5.xlarge"');
    await workflow.scan();
    expect(store.list()).toHaveLength(2);
  });

  it('is told apart from a resource that was never deployed', async () => {
    await merged();
    world.apply('a');
    await tick(1);
    world.machines.get('a')!.type = 'm5.xlarge';
    await tick(1);
    expect(only().state).toBe('merged');
    world.now += config.deployDeadlineMs;
    await tick(1);
    expect(only().state).toBe('reverted');
  });
});
