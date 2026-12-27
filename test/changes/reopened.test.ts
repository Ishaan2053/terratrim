import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import type { Workflow } from '../support/workflow.js';
import { change } from './sample.js';
import { HOUR, World, workflowFor } from './world.js';

let store: SqliteChangeStore;
let world: World;
let workflow: Workflow;
beforeEach(async () => {
  store = new SqliteChangeStore(':memory:');
  world = new World();
  workflow = await workflowFor(world, store);
  await workflow.scan();
  await workflow.advance();
});
afterEach(() => store.close());

const state = () => store.list()[0]!.state;
const tick = async (hours = 1) => {
  world.now += hours * HOUR;
  await workflow.advance();
};

async function closed(): Promise<void> {
  world.close(1);
  await tick();
  expect(state()).toBe('closed');
}

async function revertClosed(): Promise<void> {
  world.smallCpu = 99;
  world.merge(1);
  await tick();
  world.apply();
  for (let i = 0; i < 6; i++) await tick();
  expect(state()).toBe('revert_open');
  world.close(2);
  await tick();
  expect(state()).toBe('revert_closed');
}

it('picks up a pull request that was closed and reopened, and watches what it deploys', async () => {
  await closed();
  world.reopen(1);
  await tick();
  expect(state()).toBe('pr_open');
  world.smallCpu = 99;
  world.merge(1);
  await tick();
  world.apply();
  for (let i = 0; i < 6; i++) await tick();
  expect(state()).toBe('revert_open');
});

it('notices one that was reopened and merged between two ticks', async () => {
  await closed();
  world.merge(1);
  await tick();
  expect(store.list()[0]).toMatchObject({ state: 'merged', mergeCommit: world.head.id });
});

it('does the same for a revert', async () => {
  await revertClosed();
  world.reopen(2);
  await tick();
  expect(state()).toBe('revert_open');
  world.close(2);
  await tick();
  world.merge(2);
  await tick();
  expect(state()).toBe('reverted');
});

it('stops looking after a while', async () => {
  await closed();
  world.reopen(1);
  await tick(31 * 24);
  expect(state()).toBe('closed');
});

it('leaves the resource free for other proposals meanwhile', async () => {
  await closed();
  world.commit({ 'other.tf': '# new' });
  await workflow.scan();
  expect(store.list()).toHaveLength(1);
});

it('does not revive it once there is a newer change for the same resource', async () => {
  await closed();
  const newer = store.list()[0]!;
  store.insert(change({ ...newer, id: 'newer', state: 'verified', createdAt: world.now }));
  world.reopen(1);
  await tick();
  await tick();
  expect(state()).toBe('closed');
  expect(store.list()[0]!.reason).toContain('newer');
});
