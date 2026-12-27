import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineConfig, EngineEvent } from '../../src/change/engine.js';
import { SqliteChangeStore } from '../../src/change/store.js';
import type { ChangeState } from '../../src/core/types.js';
import { config, engineFor, HOUR, World } from './world.js';

let store: SqliteChangeStore;
let events: EngineEvent[];
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
  events = [];
});
afterEach(() => store.close());

const start = (world: World, overrides: Partial<EngineConfig> = {}) => engineFor(world, store, overrides, events);
const states = () => store.list().map(({ state }) => state);
const only = () => {
  const [change, ...others] = store.list();
  expect(others).toEqual([]);
  return change!;
};
const messages = (kind: 'notice' | 'error') => events.flatMap((e) => (e.kind === kind ? [e.message] : []));

/** Runs the workflow, with people cooperating, until the change is in `target`. */
async function reach(target: ChangeState, world: World, overrides: Partial<EngineConfig> = {}) {
  const engine = start(world, overrides);
  await engine.scan();
  for (let tick = 0; tick < 20 && only().state !== target; tick++) {
    if (only().state === 'pr_open' && world.prs[0]!.state === 'open') world.merge(1);
    if (only().state === 'merged') world.apply();
    await engine.advance();
    if (only().state !== target) world.now += 6 * HOUR;
  }
  expect(only().state).toBe(target);
  return engine;
}

describe('scan', () => {
  it('proposes the largest savings first, up to the limit, counting pull requests already open', async () => {
    const world = new World({ small: 10, large: 90, middle: 50 });
    const engine = start(world, { maxOpenPrs: 2 });
    await engine.scan();
    const addresses = () => store.list().map((change) => change.plan.affected[0]);
    expect(addresses()).toEqual(['aws_instance.large', 'aws_instance.middle']);
    expect(messages('notice')).toEqual(['Findings waiting until fewer than 2 pull requests are open: 1']);
    await engine.advance();
    await engine.scan();
    expect(addresses()).toHaveLength(2);
    world.close(1);
    await engine.advance();
    await engine.scan();
    expect(addresses()).toEqual(['aws_instance.large', 'aws_instance.middle', 'aws_instance.small']);
  });

  it('lists the largest saving first even though time passes during a scan', async () => {
    const world = new World({ small: 10, large: 90, middle: 50 });
    world.clock.now = () => world.now++;
    await start(world).scan();
    expect(store.list().map((change) => change.plan.affected[0])).toEqual([
      'aws_instance.large',
      'aws_instance.middle',
      'aws_instance.small',
    ]);
  });

  it('carries on past a resource that fails, and reports it', async () => {
    const world = new World({ web: 70, broken: 80 });
    world.metricsFail.add('broken');
    await start(world).scan();
    expect(only().plan.affected).toEqual(['aws_instance.web']);
    expect(store.refusals()).toEqual([
      { address: 'aws_instance.broken', code: 'insufficient-data', detail: 'Could not be evaluated: Throttled' },
    ]);
    expect(messages('error')).toEqual(['Could not be evaluated: Throttled']);
  });

  it('rejects, keeping the last refusals, when the state cannot be read', async () => {
    const world = new World();
    store.saveRefusals([{ address: 'old', code: 'drift', detail: '' }], 1);
    world.stateSource.load = async () => {
      throw new Error('AccessDenied');
    };
    const engine = start(world);
    await expect(engine.scan()).rejects.toThrow('AccessDenied');
    expect(store.refusals()).toHaveLength(1);
    expect(store.acquireLease('someone else', world.now, 1)).toBe(true);
  });

  it('refuses savings that are too small to be worth a review', async () => {
    await start(new World({ web: 4 })).scan();
    expect(store.list()).toEqual([]);
    expect(store.refusals()).toMatchObject([{ address: 'aws_instance.web', code: 'no-saving' }]);
  });

  it('does not ask again after a person closed the pull request, even from a newer commit', async () => {
    const world = new World();
    const engine = await reach('pr_open', world);
    world.close(1);
    await engine.advance();
    expect(only().state).toBe('closed');
    world.commit({ 'other.tf': '# new' });
    await engine.scan();
    expect(only().state).toBe('closed');
  });

  it('keeps secrets from the state out of the database', async () => {
    await start(new World()).scan();
    expect(only().recommendations[0]!.resource.attributes).toEqual({ instance_type: 'm5.xlarge' });
  });

  it('opens nothing in a dry run but still shows every finding', async () => {
    const world = new World({ a: 10, b: 20, c: 30 });
    const engine = start(world, { dryRun: true, maxOpenPrs: 1 });
    await engine.scan();
    await engine.advance();
    expect(states()).toEqual(['proposed', 'proposed', 'proposed']);
    expect(world.prs).toEqual([]);
    // Turning the dry run off must not open all of them at once.
    await start(world, { maxOpenPrs: 1 }).advance();
    expect(world.prs).toHaveLength(1);
  });

  it('measures findings again in a dry run, and drops the ones that no longer hold', async () => {
    const world = new World();
    const engine = start(world, { dryRun: true });
    await engine.scan();
    world.edit('m5.xlarge', 'm5.large');
    world.now += 23 * HOUR;
    await engine.advance();
    expect(states()).toEqual(['proposed']);
    world.now += 2 * HOUR;
    await engine.advance();
    expect(states()).toEqual([]);
    expect(messages('notice').join()).toContain('Dropped before opening');
  });

  it('leaves everything alone while another process holds the lease', async () => {
    store.acquireLease('other', config.lookbackDays, Number.MAX_SAFE_INTEGER / 2);
    await start(new World()).scan();
    expect(store.list()).toEqual([]);
    expect(messages('notice')).toHaveLength(1);
  });

  it('stops before writing if it loses the lease halfway', async () => {
    const world = new World();
    world.cloud.tags = async () => {
      world.now += 10 * 60_000;
      store.acquireLease('other', world.now, HOUR);
      return {};
    };
    await start(world).scan();
    expect(store.list()).toEqual([]);
    expect(messages('notice')).toEqual(['Stopped early: another process took over']);
  });
});

describe('opening', () => {
  it('plans again when the source moved, keeping the branch', async () => {
    const world = new World();
    const engine = start(world);
    await engine.scan();
    const { id } = only();
    world.commit({ 'main.tf': `# a new first line\n${world.head.files.get('main.tf')}` });
    await engine.advance();
    expect(only()).toMatchObject({ id, state: 'pr_open', baseCommit: 'commit-1' });
    const [pr] = world.prs;
    expect(pr!.request).toMatchObject({ branch: `terratrim/${id}`, baseCommit: 'commit-1' });
    expect(pr!.request.files.get('main.tf')).toMatch(/^# a new first line\n[\s\S]*"m5\.large"/);
  });

  it('keeps the original plan when only the commit moved', async () => {
    const world = new World();
    const engine = start(world);
    await engine.scan();
    world.commit({});
    await engine.advance();
    expect(only()).toMatchObject({ state: 'pr_open', baseCommit: 'commit-0' });
  });

  it('drops a proposal that no longer holds, and can propose afresh later', async () => {
    const world = new World();
    const engine = start(world);
    await engine.scan();
    world.edit('m5.xlarge', 'm5.2xlarge');
    await engine.advance();
    expect(store.list()).toEqual([]);
    expect(world.prs).toEqual([]);
    expect(messages('notice')).toEqual(['Dropped before opening a pull request: source has m5.2xlarge']);
    world.edit('m5.2xlarge', 'm5.xlarge');
    await engine.scan();
    expect(states()).toEqual(['proposed']);
  });

  it('measures an old proposal again before opening it', async () => {
    const world = new World();
    const engine = start(world);
    await engine.scan();
    world.machines.get('web')!.type = 'm5.large';
    world.now += 48 * HOUR;
    await engine.advance();
    expect(store.list()).toEqual([]);
    expect(world.prs).toEqual([]);
  });

  it('retries after the forge fails, without blocking other changes', async () => {
    const world = new World({ a: 90, b: 10 });
    const engine = start(world);
    await engine.scan();
    const ensure = world.forge.ensurePullRequest;
    let failures = 1;
    world.forge.ensurePullRequest = async (request) => {
      if (failures-- > 0) throw new Error('502');
      return ensure(request);
    };
    await engine.advance();
    expect(states()).toEqual(['proposed', 'pr_open']);
    expect(messages('error')).toEqual(['502']);
    await engine.advance();
    expect(states()).toEqual(['pr_open', 'pr_open']);
    expect(world.prs).toHaveLength(2);
  });

  it('keeps a change whose pull request may exist, and says so once', async () => {
    const world = new World();
    const engine = start(world);
    await engine.scan();
    const ensure = world.forge.ensurePullRequest;
    world.forge.ensurePullRequest = async (request) => {
      await ensure(request);
      throw new Error('timeout');
    };
    await engine.advance();
    world.forge.ensurePullRequest = ensure;
    world.edit('m5.xlarge', 'm5.2xlarge');
    await engine.advance();
    await engine.advance();
    expect(only().state).toBe('proposed');
    expect(messages('notice')).toHaveLength(1);
    world.edit('m5.2xlarge', 'm5.xlarge');
    await engine.advance();
    expect(only()).toMatchObject({ state: 'pr_open', prNumber: 1 });
    expect(world.prs).toHaveLength(1);
  });

  it('skips an unreadable row and moves the rest', async () => {
    const world = new World({ a: 90, b: 10 });
    const engine = start(world);
    await engine.scan();
    const broken = store.ids(['proposed'])[0]!;
    const get = store.get.bind(store);
    store.get = (id) => {
      if (id === broken) throw new Error('unreadable');
      return get(id);
    };
    await engine.advance();
    expect(states()).toEqual(['proposed', 'pr_open']);
    expect(messages('error')).toEqual(['unreadable']);
  });
});

describe('deployment', () => {
  it('waits, then gives up at the deadline', async () => {
    const world = new World();
    const engine = await reach('merged', world);
    await engine.advance();
    expect(only().state).toBe('merged');
    world.now += config.deployDeadlineMs;
    await engine.advance();
    expect(only()).toMatchObject({ state: 'stalled', deployedAt: null });
    expect(only().reason).toContain('has instance_type m5.xlarge, expected m5.large');
  });

  it('is superseded when the live value is something else', async () => {
    const world = new World();
    const engine = await reach('merged', world);
    world.machines.get('web')!.type = 'c5.large';
    await engine.advance();
    expect(only().state).toBe('superseded');
  });

  it('is superseded when the resource is gone from both AWS and the state', async () => {
    const world = new World();
    const engine = await reach('merged', world);
    world.machines.clear();
    await engine.advance();
    expect(only().state).toBe('superseded');
  });

  it('follows a resource that the apply replaced', async () => {
    const world = new World();
    const engine = await reach('merged', world);
    const live = world.cloud.liveAttributes;
    world.cloud.liveAttributes = async () => null;
    await engine.advance();
    expect(only().state).toBe('merged');
    world.cloud.liveAttributes = live;
    Object.assign(world.machines.get('web')!, { id: 'i-new', type: 'm5.large' });
    await engine.advance();
    expect(only().state).toBe('watching');
    world.now += 24 * HOUR;
    await engine.advance();
    expect(only().state).toBe('verified');
  });
});

describe('watching', () => {
  it('is superseded when someone resizes it by hand', async () => {
    const world = new World();
    const engine = await reach('watching', world);
    world.machines.get('web')!.type = 'm5.xlarge';
    await engine.advance();
    expect(only().state).toBe('superseded');
  });

  it('ends as inconclusive, not verified, without data', async () => {
    const world = new World();
    const engine = await reach('watching', world);
    world.cloud.metrics = async () => [];
    world.now += 24 * HOUR;
    await engine.advance();
    expect(only().state).toBe('watching');
    world.now += 48 * HOUR;
    await engine.advance();
    expect(only().state).toBe('inconclusive');
  });

  it('asks only for data since the deployment', async () => {
    const world = new World();
    const engine = await reach('watching', world);
    const deployedAt = only().deployedAt;
    const metrics = world.cloud.metrics;
    const ranges: number[] = [];
    world.cloud.metrics = (resource, names, range, period) => {
      ranges.push(range.from);
      return metrics(resource, names, range, period);
    };
    await engine.advance();
    expect(ranges).toEqual([deployedAt]);
  });
});

describe('reverting', () => {
  const regressing = () => {
    const world = new World();
    world.smallCpu = 99;
    return world;
  };

  it('starts from the current head and keeps later edits', async () => {
    const world = regressing();
    const engine = await reach('regressed', world);
    world.edit('ami-1', 'ami-2');
    await engine.advance();
    const revert = world.prs[1]!.request;
    expect(revert.branch).toBe(`terratrim/${only().id}-revert`);
    expect(revert.baseCommit).toBe(world.head.id);
    expect(revert.files.get('main.tf')).toContain('ami-2');
    expect(revert.files.get('main.tf')).toContain('m5.xlarge');
    expect(revert.body).toContain('CPU high');
    world.close(2);
    await engine.advance();
    expect(only().state).toBe('revert_closed');
  });

  it('explains once why it cannot revert, and recovers if the lines return', async () => {
    const world = regressing();
    const engine = await reach('regressed', world);
    world.edit('m5.large', 'm5.2xlarge');
    await engine.advance();
    await engine.advance();
    expect(only().state).toBe('regressed');
    expect(only().reason).toMatch(/CPU high\. .*reverted by hand/);
    expect(messages('notice')).toHaveLength(1);
    world.edit('m5.2xlarge', 'm5.large');
    await engine.advance();
    expect(only().state).toBe('revert_open');
    expect(world.prs[1]!.request.body).not.toContain('by hand');
  });

  it('opens no revert when a person already restored the source', async () => {
    const world = regressing();
    const engine = await reach('regressed', world);
    world.edit('m5.large', 'm5.xlarge');
    await engine.advance();
    expect(world.prs).toHaveLength(1);
    expect(only().state).toBe('reverted');
    expect(only().reason).toContain('already has the original value');
  });

  it('stops asking for a manual revert once a person has resized the resource', async () => {
    const world = regressing();
    const engine = await reach('regressed', world);
    world.edit('m5.large', 'm5.2xlarge');
    await engine.advance();
    world.apply();
    await engine.advance();
    expect(only().state).toBe('superseded');
    expect(only().reason).toMatch(/CPU high\. .*has instance_type m5\.2xlarge/);
  });

  it('does not suggest the same size again afterwards', async () => {
    const world = regressing();
    const engine = await reach('revert_open', world);
    world.merge(2);
    world.apply();
    await engine.advance();
    await engine.scan();
    expect(only().state).toBe('reverted');
  });

  it('opens no revert in a dry run', async () => {
    const world = regressing();
    await reach('regressed', world);
    await start(world, { dryRun: true }).advance();
    expect(world.prs).toHaveLength(1);
    expect(only().state).toBe('regressed');
  });
});

it('survives a listener that throws', async () => {
  const world = new World();
  events.push = () => {
    throw new Error('listener');
  };
  const engine = start(world);
  await engine.scan();
  await engine.advance();
  expect(states()).toEqual(['pr_open']);
});
