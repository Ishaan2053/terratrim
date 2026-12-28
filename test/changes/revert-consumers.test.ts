import { expect, it } from 'vitest';
import { CostAnalysisService } from '../../src/analysis/cost-analysis.service.js';
import { JUDGE } from '../../src/analysis/judge.js';
import { InventoryService } from '../../src/changes/inventory.service.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { createWorkflow } from '../support/workflow.js';
import { config, HOUR, portsOf, World } from './world.js';

it('warns in the revert about a resource that joined the shared value after the merge', async () => {
  const store = new SqliteChangeStore(':memory:');
  const world = new World({ a: 70, b: 70 }, 'shared');
  world.smallCpu = 99;
  // Everything but the tracer is scripted.
  const { scan, advance } = await createWorkflow(portsOf(world, store), config, [], (builder) =>
    builder
      .overrideProvider(InventoryService)
      .useValue(world.inventory)
      .overrideProvider(CostAnalysisService)
      .useValue(world.analysis)
      .overrideProvider(JUDGE)
      .useValue(world.judge),
  );
  await scan();
  await advance();
  world.merge(1);
  await advance();
  world.apply();
  await advance();
  world.commit({
    'new.tf': 'resource "aws_instance" "late" {\n  ami           = "x"\n  instance_type = local.size\n}\n',
  });
  for (let hour = 0; hour < 5; hour++) {
    world.now += HOUR;
    await advance();
  }
  const { body } = world.prs[1]!.request;
  expect(body).toContain('- `aws_instance.late`');
  expect(body).not.toContain('- `aws_instance.a`');
  store.close();
});
