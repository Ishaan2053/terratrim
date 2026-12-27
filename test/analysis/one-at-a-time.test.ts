import { expect, it } from 'vitest';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { people } from '../changes/crash.js';
import { config, HOUR, portsOf, World } from '../changes/world.js';
import { createWorkflow } from '../support/workflow.js';

it('starts the second change of a resource only after the first is verified and its size has two weeks of data', async () => {
  const world = new World();
  const store = new SqliteChangeStore(':memory:');
  const workflow = await createWorkflow(portsOf(world, store), config);
  const seen: string[][] = [];
  for (let tick = 0; tick < 50; tick++) {
    await workflow.scan();
    await workflow.advance();
    const changes = store.list().toSorted((a, b) => a.createdAt - b.createdAt);
    seen.push(changes.map((change) => `${change.recommendations[0]!.changes[0]!.to} ${change.state}`));
    people(world);
    world.now += 12 * HOUR;
  }
  const second = seen.filter((changes) => changes.length > 1);
  expect(second.length).toBeGreaterThan(0);
  for (const changes of second) expect(changes[0]).toBe('m5.large verified');
  const [first, next] = store.list().toSorted((a, b) => a.createdAt - b.createdAt);
  expect(next!.createdAt - first!.deployedAt!).toBeGreaterThanOrEqual(14 * 24 * HOUR);
  store.close();
  expect(seen.at(-1)).toEqual(['m5.large verified', 'm6a.large verified']);
  expect(world.machines.get('web')?.type).toBe('m6a.large');
});
