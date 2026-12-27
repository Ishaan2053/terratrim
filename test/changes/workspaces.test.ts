import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { createWorkflow, type Workflow } from '../support/workflow.js';
import { config, HOUR, portsOf, World } from './world.js';

let store: SqliteChangeStore;
let world: World;
let workflow: Workflow;
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
});
afterEach(() => store.close());

/** One root module in two workspaces. Both have an `aws_instance.web`, each in a state of its own. */
class Workspaces extends World {
  constructor() {
    super({ web: 70 });
    this.machines.set('staging', { id: 'i-staging', type: 'm5.xlarge', saving: 70 });
    const { load } = this.stateSource;
    this.stateSource.load = async () => {
      const [document] = (await load()) as { resources: { name: string }[] }[];
      return document!.resources.map((resource) => ({ ...document, resources: [{ ...resource, name: 'web' }] }));
    };
    const { metrics } = this.cloud;
    this.cloud.metrics = (resource, ...rest) => {
      const [name = ''] = [...this.machines].find(([, { id }]) => id === resource.id) ?? [];
      return metrics({ ...resource, name }, ...rest);
    };
  }

  override apply(): void {
    super.apply();
    this.machines.get('staging')!.type = this.machines.get('web')!.type;
  }
}

const tick = async (hours: number) => {
  for (let hour = 0; hour < hours; hour++) {
    world.now += HOUR;
    await workflow.advance();
  }
};
const only = () => {
  const [change, ...others] = store.list();
  expect(others).toEqual([]);
  return change!;
};

describe('a change to the same address in two workspaces', () => {
  beforeEach(async () => {
    world = new Workspaces();
    workflow = await createWorkflow(portsOf(world, store), config);
    await workflow.scan();
    expect(only().recommendations.map(({ resource }) => resource.id)).toEqual(['i-web', 'i-staging']);
    await workflow.advance();
    world.merge(1);
    await workflow.advance();
    world.apply();
    await workflow.advance();
    expect(only().state).toBe('watching');
  });

  it('is verified when both are healthy', async () => {
    await tick(25);
    expect(only().state).toBe('verified');
  });

  it.each(['web', 'staging'])('is reverted when %s is not', async (name) => {
    world.hot.add(name);
    await tick(6);
    expect(only().state).toBe('revert_open');
  });

  it('follows an instance that was replaced, without taking the other for it', async () => {
    await tick(2);
    world.machines.get('web')!.id = 'i-new';
    world.hot.add('web');
    await tick(6);
    expect(only().state).toBe('revert_open');
  });

  it('follows both when they are replaced one after the other', async () => {
    world.machines.get('web')!.id = 'i-new';
    await tick(1);
    world.machines.get('staging')!.id = 'i-newer';
    await tick(1);
    expect(store.deployments(only().id).map(({ resourceId }) => resourceId)).toEqual(['i-new', 'i-newer']);
    await tick(25);
    expect(only().state).toBe('verified');
  });
});
