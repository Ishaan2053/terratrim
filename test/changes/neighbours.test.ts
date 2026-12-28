import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowOptions } from '../../src/changes/changes.module-definition.js';
import { type DomainEvent, EVENT } from '../../src/events/events.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { createWorkflow, type Workflow } from '../support/workflow.js';
import { config, HOUR, portsOf, World, workflowFor } from './world.js';

let store: SqliteChangeStore;
let events: DomainEvent[];
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
  events = [];
});
afterEach(() => store.close());

const start = async (world: World, overrides: Partial<WorkflowOptions> = {}) => {
  const workflow = await workflowFor(world, store, overrides, events);
  await workflow.scan();
  return workflow;
};
const find = (name: string) => store.list().find(({ recommendations }) => recommendations[0]!.resource.name === name)!;
/** State per machine, in the order they were proposed. */
const states = () =>
  Object.fromEntries(store.list().map((change) => [change.recommendations[0]!.resource.name, change.state]));
const notices = () =>
  events.flatMap((event) => (event.name === EVENT.notice && 'message' in event ? [event.message] : []));

it('takes three neighbouring entries through the whole workflow, with the real tracer and rules', async () => {
  const world = new World({ a: 0, b: 0, c: 0 }, 'map');
  // Once verified, the rules find a second and smaller saving. It is left out here.
  const workflow = await createWorkflow(portsOf(world, store), { ...config, minMonthlySavingUsd: 20 }, events);
  let waited = 0;
  for (let tick = 0; tick < 40; tick++) {
    await workflow.scan();
    await workflow.advance();
    waited += store.list().filter(({ reason }) => reason?.startsWith('Waits until')).length;
    // One review at a time, so that the others are open for a while. Merging throws on a conflict.
    const open = world.prs.find(({ state }) => state === 'open');
    if (open && tick % 2 === 1) world.merge(open.number);
    world.apply();
    world.now += 6 * HOUR;
  }
  expect(waited).toBeGreaterThan(0);
  expect(states()).toEqual({ a: 'verified', b: 'verified', c: 'verified' });
  expect(world.prs.map(({ state }) => state)).toEqual(['merged', 'merged', 'merged']);
  expect(world.head.files.get('main.tf')).toContain('    a = "m5.large"\n    b = "m5.large"\n    c = "m5.large"\n');
});

describe('a proposal next to an open pull request', () => {
  let world: World;
  let workflow: Workflow;
  beforeEach(async () => {
    world = new World({ a: 90, b: 50, c: 10 }, 'map');
    workflow = await start(world);
    await workflow.advance();
  });

  it('waits, while the one behind it gets its turn', () => {
    expect(states()).toEqual({ a: 'pr_open', b: 'proposed', c: 'pr_open' });
    expect(find('b').reason).toBe(
      `Waits until the pull request for aws_instance.a (change ${find('a').id}) is merged or closed, because it edits the same or adjacent lines`,
    );
  });

  it('says so once', async () => {
    for (let i = 0; i < 3; i++) await workflow.advance();
    expect(notices()).toEqual([find('b').reason]);
    expect(store.events(find('b').id)).toHaveLength(2);
  });

  it('is planned again when the last neighbour has been merged', async () => {
    world.merge(1);
    await workflow.advance();
    expect(find('b')).toMatchObject({ state: 'proposed', reason: expect.stringContaining('aws_instance.c') });
    world.merge(2);
    // `b` comes before `c`, so it learns of the merge one tick later.
    await workflow.advance();
    await workflow.advance();
    expect(find('b')).toMatchObject({ state: 'pr_open', baseCommit: 'commit-2' });
    world.merge(3);
    expect(world.head.files.get('main.tf')).not.toContain('m5.xlarge');
  });

  it('opens when the neighbours have been closed', async () => {
    world.close(1);
    world.close(2);
    await workflow.advance();
    await workflow.advance();
    expect(states()).toEqual({ a: 'closed', b: 'pr_open', c: 'closed' });
  });

  it('still waits after the lines have moved, without being measured again each time', async () => {
    for (let i = 0; i < 2; i++) {
      world.commit({ 'main.tf': `# a new first line\n${world.head.files.get('main.tf')}` });
      await workflow.advance();
    }
    expect(find('b')).toMatchObject({ state: 'proposed', baseCommit: 'commit-0' });
  });

  it('does not wait for a pull request that conflicts with the base branch already', async () => {
    world.edit('    a = "m5.xlarge"', '    a = "m5.4xlarge"');
    world.close(2);
    await workflow.advance();
    await workflow.advance();
    expect(states()).toEqual({ a: 'pr_open', b: 'pr_open', c: 'closed' });
    world.merge(3);
  });

  it('is not held up by a neighbour whose row is unreadable', async () => {
    const [a, b, get] = [find('a').id, find('b').id, store.get.bind(store)];
    const unreadable = () => {
      throw new Error('unreadable');
    };
    store.get = (id) => (id === a ? unreadable() : get(id));
    // One such row fails the whole list.
    store.list = unreadable;
    world.close(2);
    await workflow.advance();
    await workflow.advance();
    expect(get(b)?.state).toBe('pr_open');
  });

  it('is finished all the same if it was attempted before', async () => {
    store.markAttempt(find('b').id, 'proposed');
    await workflow.advance();
    expect(find('b').state).toBe('pr_open');
  });
});

it('waits for a pull request that may exist although it was not recorded', async () => {
  const world = new World({ a: 90, b: 50 }, 'map');
  const workflow = await start(world);
  const ensure = world.forge.ensurePullRequest;
  world.forge.ensurePullRequest = async (request) => {
    await ensure(request);
    throw new Error('timeout');
  };
  await workflow.advance();
  world.forge.ensurePullRequest = ensure;
  expect(world.prs).toHaveLength(1);
  await workflow.advance();
  expect(states()).toEqual({ a: 'pr_open', b: 'proposed' });
});

it('leaves its place under the limit to others', async () => {
  const world = new World({ a: 90, b: 50, c: 10, d: 20 }, 'map');
  const workflow = await start(world, { maxOpenPrs: 2 });
  await workflow.advance();
  expect(states()).toEqual({ a: 'pr_open', b: 'proposed' });
  await workflow.scan();
  await workflow.advance();
  expect(states()).toEqual({ a: 'pr_open', b: 'proposed', d: 'pr_open' });
  await workflow.scan();
  expect(store.list()).toHaveLength(3);
  await workflow.advance();
  expect(find('b').reason).toBe('Waits until fewer than 2 pull requests are open');
  world.close(1);
  await workflow.advance();
  await workflow.advance();
  expect(states()).toEqual({ a: 'closed', b: 'pr_open', d: 'pr_open' });
});

it('compares again after planning again, as the source may have brought the lines together', async () => {
  const world = new World({ a: 90, b: 50 });
  const workflow = await start(world);
  // In blocks of their own the two are far apart. A colleague then moves both sizes into a map.
  world.commit({ 'main.tf': new World({ a: 90, b: 50 }, 'map').head.files.get('main.tf')! });
  await workflow.advance();
  expect(states()).toEqual({ a: 'pr_open', b: 'proposed' });
  expect(find('b')).toMatchObject({ baseCommit: 'commit-1', reason: expect.stringMatching(/^Waits until/) });
});

describe('next to a revert', () => {
  it('waits for the revert, also before that is open', async () => {
    const world = new World({ a: 90, b: 50 }, 'map');
    world.metricsFail.add('b');
    world.hot.add('a');
    const workflow = await start(world);
    await workflow.advance();
    world.merge(1);
    await workflow.advance();
    world.apply();
    world.metricsFail.clear();
    await workflow.advance();
    world.now += 6 * HOUR;
    const ensure = world.forge.ensurePullRequest;
    world.forge.ensurePullRequest = async () => {
      throw new Error('502');
    };
    await workflow.advance();
    await workflow.scan();
    await workflow.advance();
    expect(states()).toEqual({ a: 'regressed', b: 'proposed' });
    expect(store.attempted(find('b').id)).toBe(false);
    expect(find('b').reason).toContain('Waits until the revert for aws_instance.a');
    world.forge.ensurePullRequest = ensure;
    await workflow.advance();
    expect(states()).toEqual({ a: 'revert_open', b: 'proposed' });
    world.merge(2);
    await workflow.advance();
    expect(states()).toEqual({ a: 'reverted', b: 'pr_open' });
    world.merge(3);
  });

  it('never makes the revert wait', async () => {
    const world = new World({ a: 90, b: 50 }, 'map');
    world.hot.add('a');
    const workflow = await start(world);
    await workflow.advance();
    world.merge(1);
    await workflow.advance();
    world.apply();
    expect(states()).toEqual({ a: 'merged', b: 'pr_open' });
    for (let i = 0; i < 3; i++) {
      await workflow.advance();
      world.now += 6 * HOUR;
    }
    expect(states()).toEqual({ a: 'revert_open', b: 'pr_open' });
  });
});
