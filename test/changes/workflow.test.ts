import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowOptions } from '../../src/changes/changes.module-definition.js';
import type { ChangeState } from '../../src/core/lifecycle.js';
import { BranchUnusableError } from '../../src/core/ports.js';
import { type DomainEvent, EVENT } from '../../src/events/events.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { config, HOUR, World, workflowFor } from './world.js';

let store: SqliteChangeStore;
let events: DomainEvent[];
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
  events = [];
});
afterEach(() => store.close());

const start = (world: World, overrides: Partial<WorkflowOptions> = {}) => workflowFor(world, store, overrides, events);
const states = () => store.list().map(({ state }) => state);
const only = () => {
  const [change, ...others] = store.list();
  expect(others).toEqual([]);
  return change!;
};
const messages = (kind: 'notice' | 'failure') =>
  events.flatMap((event) => ('message' in event && event.name === EVENT[kind] ? [event.message] : []));

/** Runs the workflow, with people cooperating, until the change is in `target`. */
async function reach(target: ChangeState, world: World, overrides: Partial<WorkflowOptions> = {}) {
  const workflow = await start(world, overrides);
  await workflow.scan();
  for (let tick = 0; tick < 20 && only().state !== target; tick++) {
    if (only().state === 'pr_open' && world.prs[0]!.state === 'open') world.merge(1);
    if (only().state === 'merged') world.apply();
    await workflow.advance();
    if (only().state !== target) world.now += 6 * HOUR;
  }
  expect(only().state).toBe(target);
  return workflow;
}

describe('scan', () => {
  it('proposes the largest savings first, up to the limit, counting pull requests already open', async () => {
    const world = new World({ small: 10, large: 90, middle: 50 });
    const workflow = await start(world, { maxOpenPrs: 2 });
    await workflow.scan();
    const addresses = () => store.list().map((change) => change.plan.affected[0]);
    expect(addresses()).toEqual(['aws_instance.large', 'aws_instance.middle']);
    expect(messages('notice')).toEqual(['Findings waiting until fewer than 2 pull requests are open: 1']);
    await workflow.advance();
    await workflow.scan();
    expect(addresses()).toHaveLength(2);
    world.close(1);
    await workflow.advance();
    await workflow.scan();
    expect(addresses()).toEqual(['aws_instance.large', 'aws_instance.middle', 'aws_instance.small']);
  });

  it('lists the largest saving first even though time passes during a scan', async () => {
    const world = new World({ small: 10, large: 90, middle: 50 });
    world.clock.now = () => world.now++;
    await (await start(world)).scan();
    expect(store.list().map((change) => change.plan.affected[0])).toEqual([
      'aws_instance.large',
      'aws_instance.middle',
      'aws_instance.small',
    ]);
  });

  it('carries on past a resource that fails, and reports it', async () => {
    const world = new World({ web: 70, broken: 80 });
    world.metricsFail.add('broken');
    expect(await (await start(world)).scan()).toEqual({ checked: 2, failed: 1 });
    expect(only().plan.affected).toEqual(['aws_instance.web']);
    expect(store.refusals()).toEqual([
      { address: 'aws_instance.broken', code: 'evaluation-failed', detail: 'Could not be evaluated: Throttled' },
    ]);
    expect(messages('failure')).toEqual(['Could not be evaluated: Throttled']);
  });

  it('rejects, keeping the last refusals, when the state cannot be read', async () => {
    const world = new World();
    store.saveRefusals([{ address: 'old', code: 'drift', detail: '' }], 1);
    world.stateSource.load = async () => {
      throw new Error('AccessDenied');
    };
    const workflow = await start(world);
    await expect(workflow.scan()).rejects.toThrow('AccessDenied');
    expect(store.refusals()).toHaveLength(1);
    expect(store.acquireLease('someone else', world.now, 1)).toBe(true);
  });

  it('refuses savings that are too small to be worth a review', async () => {
    await (await start(new World({ web: 4 }))).scan();
    expect(store.list()).toEqual([]);
    expect(store.refusals()).toMatchObject([{ address: 'aws_instance.web', code: 'no-saving' }]);
  });

  it('does not ask again after a person closed the pull request, even from a newer commit', async () => {
    const world = new World();
    const workflow = await reach('pr_open', world);
    world.close(1);
    await workflow.advance();
    expect(only().state).toBe('closed');
    world.commit({ 'other.tf': '# new' });
    await workflow.scan();
    expect(only().state).toBe('closed');
  });

  it('keeps secrets from the state out of the database', async () => {
    await (await start(new World())).scan();
    expect(only().recommendations[0]!.resource.attributes).toEqual({ instance_type: 'm5.xlarge' });
  });

  it('opens nothing in a dry run but still shows every finding', async () => {
    const world = new World({ a: 10, b: 20, c: 30 });
    const workflow = await start(world, { dryRun: true, maxOpenPrs: 1 });
    await workflow.scan();
    await workflow.advance();
    expect(states()).toEqual(['proposed', 'proposed', 'proposed']);
    expect(world.prs).toEqual([]);
    // Turning the dry run off must not open all of them at once.
    await (await start(world, { maxOpenPrs: 1 })).advance();
    expect(world.prs).toHaveLength(1);
  });

  it('measures findings again in a dry run, and drops the ones that no longer hold', async () => {
    const world = new World();
    const workflow = await start(world, { dryRun: true });
    await workflow.scan();
    world.edit('m5.xlarge', 'm5.large');
    world.now += 23 * HOUR;
    await workflow.advance();
    expect(states()).toEqual(['proposed']);
    world.now += 2 * HOUR;
    await workflow.advance();
    expect(states()).toEqual([]);
    expect(messages('notice').join()).toContain('Dropped before opening');
  });

  it('applies a raised minimum to findings that wait to be opened', async () => {
    const world = new World({ a: 7, b: 70 });
    await (await start(world, { dryRun: true })).scan();
    expect(states()).toHaveLength(2);
    await (await start(world, { dryRun: true, minMonthlySavingUsd: 50 })).advance();
    expect(only().plan.affected).toEqual(['aws_instance.b']);
    expect(messages('notice')).toEqual([
      'Dropped before opening a pull request: Saves about $7.00 a month, below the configured minimum of $50',
    ]);
    const workflow = await start(world, { minMonthlySavingUsd: 80 });
    await workflow.advance();
    expect(store.list()).toEqual([]);
    expect(world.prs).toEqual([]);
  });

  it('drops a finding that turns out to save too little when it is measured again', async () => {
    const world = new World();
    const workflow = await start(world);
    await workflow.scan();
    world.machines.get('web')!.saving = 4;
    world.now += 48 * HOUR;
    await workflow.advance();
    expect(store.list()).toEqual([]);
    expect(world.prs).toEqual([]);
    expect(messages('notice').join()).toContain('Saves about $4.00 a month, below the configured minimum of $5');
  });

  it('leaves everything alone while another process holds the lease', async () => {
    store.acquireLease('other', config.lookbackDays, Number.MAX_SAFE_INTEGER / 2);
    expect(await (await start(new World())).scan()).toBeNull();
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
    expect(await (await start(world)).scan()).toBeNull();
    expect(store.list()).toEqual([]);
    expect(messages('notice')).toEqual(['Stopped early: another process took over']);
  });
});

describe('opening', () => {
  it('plans again when the source moved, keeping the branch', async () => {
    const world = new World();
    const workflow = await start(world);
    await workflow.scan();
    const { id } = only();
    world.commit({ 'main.tf': `# a new first line\n${world.head.files.get('main.tf')}` });
    await workflow.advance();
    expect(only()).toMatchObject({ id, state: 'pr_open', baseCommit: 'commit-1' });
    const [pr] = world.prs;
    expect(pr!.request).toMatchObject({ branch: `terratrim/${id}`, baseCommit: 'commit-1' });
    expect(pr!.request.files.get('main.tf')).toMatch(/^# a new first line\n[\s\S]*"m5\.large"/);
  });

  it('keeps the original plan when only the commit moved', async () => {
    const world = new World();
    const workflow = await start(world);
    await workflow.scan();
    world.commit({});
    await workflow.advance();
    expect(only()).toMatchObject({ state: 'pr_open', baseCommit: 'commit-0' });
  });

  it('drops a proposal that no longer holds, and can propose afresh later', async () => {
    const world = new World();
    const workflow = await start(world);
    await workflow.scan();
    world.edit('m5.xlarge', 'm5.2xlarge');
    await workflow.advance();
    expect(store.list()).toEqual([]);
    expect(world.prs).toEqual([]);
    expect(messages('notice')).toEqual(['Dropped before opening a pull request: source has m5.2xlarge']);
    world.edit('m5.2xlarge', 'm5.xlarge');
    await workflow.scan();
    expect(states()).toEqual(['proposed']);
  });

  it('measures an old proposal again before opening it', async () => {
    const world = new World();
    const workflow = await start(world);
    await workflow.scan();
    world.machines.get('web')!.type = 'm5.large';
    world.now += 48 * HOUR;
    await workflow.advance();
    expect(store.list()).toEqual([]);
    expect(world.prs).toEqual([]);
  });

  it('retries after the forge fails, without blocking other changes', async () => {
    const world = new World({ a: 90, b: 10 });
    const workflow = await start(world);
    await workflow.scan();
    const ensure = world.forge.ensurePullRequest;
    let failures = 1;
    world.forge.ensurePullRequest = async (request) => {
      if (failures-- > 0) throw new Error('502');
      return ensure(request);
    };
    expect(await workflow.advance()).toEqual({ checked: 2, failed: 1 });
    expect(states()).toEqual(['proposed', 'pr_open']);
    expect(messages('failure')).toEqual(['502']);
    await workflow.advance();
    expect(states()).toEqual(['pr_open', 'pr_open']);
    expect(world.prs).toHaveLength(2);
  });

  it('records the pull request of an earlier attempt although the change is no longer valid', async () => {
    const world = new World();
    const workflow = await start(world);
    await workflow.scan();
    const ensure = world.forge.ensurePullRequest;
    world.forge.ensurePullRequest = async (request) => {
      await ensure(request);
      throw new Error('timeout');
    };
    await workflow.advance();
    world.forge.ensurePullRequest = ensure;
    world.edit('m5.xlarge', 'm5.2xlarge');
    await workflow.advance();
    expect(only()).toMatchObject({ state: 'pr_open', prNumber: 1 });
    expect(only().reason).toContain('no longer valid (source has m5.2xlarge)');
    world.close(1);
    await workflow.advance();
    expect(only().state).toBe('closed');
    expect(world.prs).toHaveLength(1);
  });

  it('frees the place of a change whose attempt failed and that is no longer valid', async () => {
    const world = new World({ a: 90, b: 10 });
    const workflow = await start(world, { maxOpenPrs: 1 });
    await workflow.scan();
    const ensure = world.forge.ensurePullRequest;
    world.forge.ensurePullRequest = async () => {
      throw new Error('403');
    };
    await workflow.advance();
    world.forge.ensurePullRequest = ensure;
    world.edit('m5.xlarge', 'm5.2xlarge');
    await workflow.advance();
    expect(store.list()).toEqual([]);
    await workflow.scan();
    await workflow.advance();
    expect(only()).toMatchObject({ state: 'pr_open', plan: { affected: ['aws_instance.b'] } });
  });

  it('keeps the change while the forge cannot say whether there is a pull request', async () => {
    const world = new World();
    const workflow = await start(world);
    await workflow.scan();
    store.markAttempt(only().id, 'proposed');
    world.edit('m5.xlarge', 'm5.2xlarge');
    world.forge.findPullRequest = async () => {
      throw new Error('502');
    };
    await workflow.advance();
    expect(only().state).toBe('proposed');
    expect(messages('failure')).toEqual(['502']);
  });

  it('does not drop it if another process took over while the forge was asked', async () => {
    const world = new World();
    const workflow = await start(world);
    await workflow.scan();
    store.markAttempt(only().id, 'proposed');
    world.edit('m5.xlarge', 'm5.2xlarge');
    world.forge.findPullRequest = async () => {
      world.now += 10 * 60_000;
      store.acquireLease('other', world.now, HOUR);
      return null;
    };
    expect(await workflow.advance()).toBeNull();
    expect(only().state).toBe('proposed');
  });

  describe('when a crash left a branch without a pull request', () => {
    /** The branch exists, the process died, and nobody has seen a pull request. */
    const crashed = async (world: World) => {
      await (await start(world)).scan();
      world.betweenBranchAndPr = () => {
        throw new Error('killed');
      };
      await (await start(world)).advance();
      world.betweenBranchAndPr = () => {};
      events.length = 0;
      expect(only().state).toBe('proposed');
      expect(world.prs).toEqual([]);
      return start(world);
    };

    it('moves to another branch if the source has changed since, says so once, and leaves the old one alone', async () => {
      const world = new World();
      const workflow = await crashed(world);
      const { id } = only();
      const left = world.branches.get(`terratrim/${id}`);
      world.edit('ami-1', 'ami-2');
      await workflow.advance();
      expect(world.prs).toEqual([]);
      await workflow.advance();
      await workflow.advance();
      expect(only()).toMatchObject({ id, state: 'pr_open', prNumber: 1 });
      expect(world.prs.map((pr) => pr.request.branch)).toEqual([`terratrim/${id}-2`]);
      expect(world.prs[0]!.request.files.get('main.tf')).toContain('ami-2');
      expect(world.branches.get(`terratrim/${id}`)).toBe(left);
      expect(messages('failure')).toEqual([]);
      expect(messages('notice')).toEqual([expect.stringContaining(`terratrim/${id} can be deleted`)]);
    });

    it('drops the change if someone has merged that branch by hand', async () => {
      const world = new World();
      const workflow = await crashed(world);
      world.commit(Object.fromEntries(world.branches.get(`terratrim/${only().id}`)!));
      const ensure = world.forge.ensurePullRequest;
      world.forge.ensurePullRequest = async (request) => {
        await ensure(request);
        world.prs.pop();
        throw new BranchUnusableError('holds nothing new');
      };
      await workflow.advance();
      await workflow.advance();
      expect(store.list()).toEqual([]);
      expect(messages('failure')).toEqual([]);
    });

    it('names the branch in use when it drops the change', async () => {
      const world = new World();
      const workflow = await crashed(world);
      const { id } = only();
      world.edit('ami-1', 'ami-2');
      await workflow.advance();
      store.markAttempt(id, 'proposed');
      world.edit('m5.xlarge', 'm5.2xlarge');
      await workflow.advance();
      expect(store.list()).toEqual([]);
      expect(messages('notice').at(-1)).toContain(`Branch terratrim/${id}-2 can be deleted`);
    });
  });

  it('skips an unreadable row and moves the rest', async () => {
    const world = new World({ a: 90, b: 10 });
    const workflow = await start(world);
    await workflow.scan();
    const broken = store.ids(['proposed'])[0]!;
    const get = store.get.bind(store);
    store.get = (id) => {
      if (id === broken) throw new Error('unreadable');
      return get(id);
    };
    await workflow.advance();
    expect(states()).toEqual(['proposed', 'pr_open']);
    expect(messages('failure')).toEqual(['unreadable']);
  });
});

describe('deployment', () => {
  it('waits, then gives up at the deadline', async () => {
    const world = new World();
    const workflow = await reach('merged', world);
    await workflow.advance();
    expect(only().state).toBe('merged');
    world.now += config.deployDeadlineMs;
    await workflow.advance();
    expect(only()).toMatchObject({ state: 'stalled', deployedAt: null });
    expect(only().reason).toContain('has instance_type m5.xlarge, expected m5.large');
  });

  it('is superseded when the live value is something else', async () => {
    const world = new World();
    const workflow = await reach('merged', world);
    world.machines.get('web')!.type = 'c5.large';
    await workflow.advance();
    expect(only().state).toBe('superseded');
  });

  it('is superseded when the resource is gone from both AWS and the state', async () => {
    const world = new World();
    const workflow = await reach('merged', world);
    world.machines.clear();
    await workflow.advance();
    // It could be in the middle of a replacement.
    expect(only().state).toBe('merged');
    world.now += 6 * HOUR;
    await workflow.advance();
    expect(only().state).toBe('superseded');
  });

  it('follows a resource that the apply replaced', async () => {
    const world = new World();
    const workflow = await reach('merged', world);
    const live = world.cloud.liveAttributes;
    world.cloud.liveAttributes = async () => null;
    await workflow.advance();
    expect(only().state).toBe('merged');
    world.cloud.liveAttributes = live;
    Object.assign(world.machines.get('web')!, { id: 'i-new', type: 'm5.large' });
    await workflow.advance();
    expect(only().state).toBe('watching');
    world.now += 24 * HOUR;
    await workflow.advance();
    expect(only().state).toBe('verified');
  });
});

describe('watching', () => {
  it('is superseded when someone resizes it by hand', async () => {
    const world = new World();
    const workflow = await reach('watching', world);
    world.machines.get('web')!.type = 'c5.large';
    await workflow.advance();
    expect(only().state).toBe('superseded');
  });

  it('ends as inconclusive, not verified, without data', async () => {
    const world = new World();
    const workflow = await reach('watching', world);
    world.cloud.metrics = async () => [];
    world.now += 24 * HOUR;
    await workflow.advance();
    expect(only().state).toBe('watching');
    world.now += 48 * HOUR;
    await workflow.advance();
    expect(only().state).toBe('inconclusive');
  });

  it('ends as inconclusive when the metrics still cannot be read at the deadline', async () => {
    const world = new World();
    const workflow = await reach('watching', world);
    world.metricsFail.add('web');
    world.now += 48 * HOUR;
    await workflow.advance();
    expect(only().state).toBe('watching');
    expect(messages('failure')).toEqual(['Throttled']);
    world.now += 24 * HOUR;
    await workflow.advance();
    expect(only().state).toBe('inconclusive');
    expect(only().reason).toContain('Throttled');
    expect(messages('failure')).toHaveLength(1);
  });

  it('asks only for data since the deployment', async () => {
    const world = new World();
    const workflow = await reach('watching', world);
    const deployedAt = only().deployedAt;
    const metrics = world.cloud.metrics;
    const ranges: number[] = [];
    world.cloud.metrics = (resource, names, range, period) => {
      ranges.push(range.from);
      return metrics(resource, names, range, period);
    };
    await workflow.advance();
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
    const workflow = await reach('regressed', world);
    world.edit('ami-1', 'ami-2');
    await workflow.advance();
    const revert = world.prs[1]!.request;
    expect(revert.branch).toBe(`terratrim/${only().id}-revert`);
    expect(revert.baseCommit).toBe(world.head.id);
    expect(revert.files.get('main.tf')).toContain('ami-2');
    expect(revert.files.get('main.tf')).toContain('m5.xlarge');
    expect(revert.body).toContain('CPU high');
    world.close(2);
    await workflow.advance();
    expect(only().state).toBe('revert_closed');
  });

  it('explains once why it cannot revert, and recovers if the lines return', async () => {
    const world = regressing();
    const workflow = await reach('regressed', world);
    world.edit('m5.large', 'm5.2xlarge');
    await workflow.advance();
    await workflow.advance();
    expect(only().state).toBe('regressed');
    expect(only().reason).toMatch(/CPU high\. .*reverted by hand/);
    expect(messages('notice')).toHaveLength(1);
    world.edit('m5.2xlarge', 'm5.large');
    await workflow.advance();
    expect(only().state).toBe('revert_open');
    expect(world.prs[1]!.request.body).not.toContain('by hand');
  });

  it('names resources that started to use the value after the change', async () => {
    const world = regressing();
    const workflow = await reach('regressed', world);
    world.planner.consumers = () => ({
      addresses: ['aws_instance.web', 'module.api.aws_instance.new'],
      problems: [],
    });
    await workflow.advance();
    const { body } = world.prs[1]!.request;
    expect(body).toContain('- `module.api.aws_instance.new`');
    expect(body).not.toContain('- `aws_instance.web`');
  });

  it('is not held up when those cannot be traced', async () => {
    const world = regressing();
    const workflow = await reach('regressed', world);
    world.planner.consumers = () => {
      throw new Error('parse error');
    };
    await workflow.advance();
    expect(only().state).toBe('revert_open');
    expect(world.prs[1]!.request.body).toContain(
      'could not tell which other resources use this value by now: parse error',
    );
  });

  it('opens no revert when a person already restored the source', async () => {
    const world = regressing();
    const workflow = await reach('regressed', world);
    world.edit('m5.large', 'm5.xlarge');
    await workflow.advance();
    expect(world.prs).toHaveLength(1);
    expect(only().state).toBe('reverted');
    expect(only().reason).toContain('already has the original value');
  });

  it('stops asking for a manual revert once a person has resized the resource', async () => {
    const world = regressing();
    const workflow = await reach('regressed', world);
    world.edit('m5.large', 'm5.2xlarge');
    await workflow.advance();
    world.apply();
    await workflow.advance();
    expect(only().state).toBe('superseded');
    expect(only().reason).toMatch(/CPU high\. .*has instance_type m5\.2xlarge/);
  });

  it('does not suggest the same size again afterwards', async () => {
    const world = regressing();
    const workflow = await reach('revert_open', world);
    world.merge(2);
    world.apply();
    await workflow.advance();
    await workflow.scan();
    expect(only().state).toBe('reverted');
  });

  it('opens no revert in a dry run', async () => {
    const world = regressing();
    await reach('regressed', world);
    await (await start(world, { dryRun: true })).advance();
    expect(world.prs).toHaveLength(1);
    expect(only().state).toBe('regressed');
  });
});

it('survives a listener that throws', async () => {
  const world = new World();
  events.push = () => {
    throw new Error('listener');
  };
  const workflow = await start(world);
  await workflow.scan();
  await workflow.advance();
  expect(states()).toEqual(['pr_open']);
});
