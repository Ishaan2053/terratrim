import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SourcePlanner } from '../src/changes/source-planner.js';
import { mapLimit, PARALLEL_READS } from '../src/core/concurrency.js';
import { parseHcl } from '../src/hcl/index.js';
import { SqliteChangeStore } from '../src/persistence/sqlite-change-store.js';
import { change } from './changes/sample.js';
import { config, World, workflowFor } from './changes/world.js';
import { BIG, recommend, resource, web } from './terraform/planning.js';

vi.mock('../src/hcl/index.js', async (original) => {
  const actual = await original<typeof import('../src/hcl/index.js')>();
  return { ...actual, parseHcl: vi.fn(actual.parseHcl) };
});

let store: SqliteChangeStore;
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
});

const manyMachines = (count: number, layout?: 'shared') =>
  new World(Object.fromEntries(Array.from({ length: count }, (_, i) => [`m${i}`, 10])), layout);

/** The most calls of one method of `world.cloud` that were unanswered at the same time. */
function mostAtOnce(world: World, method: 'metrics' | 'liveAttributes'): () => number {
  let running = 0;
  let most = 0;
  const real = world.cloud[method] as (...args: unknown[]) => Promise<unknown>;
  world.cloud[method] = async (...args: unknown[]): Promise<never> => {
    most = Math.max(most, ++running);
    await new Promise((done) => setImmediate(done));
    running--;
    return (await real(...args)) as never;
  };
  return () => most;
}

it('reads the finished changes as often for many resources as for one', async () => {
  for (let i = 0; i < 3; i++) store.insert(change({ id: `old-${i}`, state: 'verified' }));
  const list = vi.spyOn(store, 'list');
  const reads: number[] = [];
  for (const world of [new World(), manyMachines(40)]) {
    list.mockClear();
    const workflow = await workflowFor(world, store, { dryRun: true });
    expect(await workflow.scan()).toEqual({ checked: world.machines.size, failed: 0 });
    reads.push(list.mock.calls.length);
  }
  expect(reads[1]).toBe(reads[0]);
});

it('reads only a few resources at a time, also when one change covers many', async () => {
  const world = manyMachines(3 * PARALLEL_READS, 'shared');
  const metrics = mostAtOnce(world, 'metrics');
  const live = mostAtOnce(world, 'liveAttributes');
  const workflow = await workflowFor(world, store);
  await workflow.scan();
  expect(metrics()).toBe(PARALLEL_READS);
  await workflow.advance();
  world.merge(1);
  world.apply();
  for (let i = 0; i < 3; i++) await workflow.advance();
  expect(store.list().map(({ state }) => state)).toEqual(['watching']);
  expect(metrics()).toBe(PARALLEL_READS);
  expect(live()).toBe(PARALLEL_READS);
});

function plannedModules(count: number) {
  const names = Array.from({ length: count }, (_, i) => `m${i}`);
  const files = new Map([
    ['main.tf', names.map((name) => `module "${name}" {\n  source = "./${name}"\n}\n`).join('')],
    ...names.map((name) => [`${name}/main.tf`, web(`"${BIG}"`)] as const),
  ]);
  const resources = names.map((name) => resource(`module.${name}.aws_instance.web`));
  return new SourcePlanner(config).plan({ files, resources, recommendations: resources.map((r) => recommend(r)) });
}

it('parses each file once, and again only where an edit changes it', async () => {
  vi.mocked(parseHcl).mockClear();
  expect((await plannedModules(20)).plans).toHaveLength(20);
  expect(parseHcl).toHaveBeenCalledTimes(1 + 20 + 20);
});

it('lets the process answer requests while it plans', async () => {
  // Every look at the clock finds that too much time has passed.
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000));
  let answered = 0;
  const requests = setInterval(() => answered++, 0);
  const planned = await plannedModules(20);
  clearInterval(requests);
  expect(planned.plans).toHaveLength(20);
  expect(answered).toBeGreaterThan(0);
});

it('starts nothing new after a failure, and keeps the order of the items', async () => {
  const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
  expect(
    await mapLimit([3, 1, 2], 2, async (n) => {
      await later(n);
      return n * 2;
    }),
  ).toEqual([6, 2, 4]);
  const started: number[] = [];
  const failing = mapLimit([1, 2, 3, 4], 1, async (n) => {
    started.push(n);
    if (n === 2) throw new Error('no');
  });
  await expect(failing).rejects.toThrow('no');
  expect(started).toEqual([1, 2]);
});
