import { expect, it } from 'vitest';
import type { AttributeChange } from '../../src/core/types.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { World, workflowFor } from './world.js';

it('does not suggest gp3 again when only the figures that go with it have changed', async () => {
  const world = new World();
  const store = new SqliteChangeStore(':memory:');
  let changes: AttributeChange[] = [];
  const { evaluate } = world.analysis;
  world.analysis.evaluate = (input) => {
    const result = evaluate(input);
    return result.ok ? { ok: true, recommendation: { ...result.recommendation, changes } } : result;
  };
  const workflow = await workflowFor(world, store);
  const suggest = async (type: string, iops: number) => {
    changes = [
      { attribute: 'type', from: 'gp2', to: type },
      { attribute: 'iops', from: null, to: iops },
    ];
    await workflow.scan();
    await workflow.advance();
    return world.prs.length;
  };
  expect(await suggest('gp3', 4914)).toBe(1);
  world.close(1);
  await workflow.advance();
  expect(await suggest('gp3', 4918)).toBe(1);
  expect(await suggest('io2', 4918)).toBe(2);
  store.close();
});
