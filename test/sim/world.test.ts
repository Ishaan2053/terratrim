import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChangeState } from '../../src/core/lifecycle.js';
import type { Forge, OpenPullRequest } from '../../src/core/ports.js';
import { DAY_MS, HOUR_MS } from '../../src/core/time.js';
import type { Change } from '../../src/core/types.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { loadShop, type Shop, SimWorld } from '../../src/sim/world.js';
import { simulatedWorkflow } from '../support/workflow.js';

const shop: Shop = await loadShop();
const API = 'aws_instance.api';
let store: SqliteChangeStore;
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
});
afterEach(() => store.close());

const about = (address: string): Change => store.list().find((change) => change.plan.affected.includes(address))!;
const history = (address: string): ChangeState[] => store.events(about(address).id).map(({ to }) => to);
/** Over a whole week, so that weekends do not count as a change. */
const weeklyPeak = async (world: SimWorld, address: string) => {
  const to = world.clock.now();
  const range = { from: to - 7 * DAY_MS, to };
  const [series] = await world.account.cloud.metrics(world.resource(address), ['cpu_percent'], range, 3600);
  return Math.max(...series!.points.map(({ v }) => v));
};

describe('the pretend account', () => {
  it('is deterministic, whatever the order and range of the questions', async () => {
    const [a, b] = [new SimWorld(shop), new SimWorld(shop)];
    const to = a.clock.now();
    const read = (world: SimWorld, from: number) =>
      world.account.cloud.metrics(world.resource(API), ['cpu_percent', 'memory_used_percent'], { from, to }, 300);
    const whole = await read(a, to - 3 * DAY_MS);
    await read(b, to - DAY_MS);
    expect(await read(b, to - 3 * DAY_MS)).toEqual(whole);
    const other = new SimWorld(shop, { seed: 'other' });
    expect(await read(other, to - 3 * DAY_MS)).not.toEqual(whole);
  });

  it('scales load with the size, and leaves the past as it was', async () => {
    const world = new SimWorld(shop);
    const before = await weeklyPeak(world, API);
    const { id } = world.resource(API);
    const resizedAt = world.clock.now();
    world.account.resize(id, { instance_type: 'c6i.2xlarge' });
    world.clock.advance(7 * DAY_MS);
    expect((await weeklyPeak(world, API)) / before).toBeCloseTo(2, 1);
    const range = { from: resizedAt - 7 * DAY_MS, to: resizedAt };
    const [past] = await world.account.cloud.metrics(world.resource(API), ['cpu_percent'], range, 3600);
    expect(Math.max(...past!.points.map(({ v }) => v))).toBe(before);
  });

  it('is quieter at night and at the weekend', async () => {
    const world = new SimWorld(shop);
    const at = async (day: number, hour: number) => {
      const from = Date.UTC(2026, 0, day, hour);
      const range = { from, to: from + HOUR_MS };
      return (await world.account.cloud.metrics(world.resource(API), ['cpu_percent'], range, 3600))[0]!.points[0]!.v;
    };
    // 2 January 2026 is a Friday.
    expect(await at(2, 3)).toBeLessThan((await at(2, 15)) * 0.5);
    expect(await at(3, 15)).toBeLessThan((await at(2, 15)) * 0.8);
  });

  it('never reveals the future, unfinished periods or missing metrics, and gives the engine nothing to change', async () => {
    const world = new SimWorld(shop);
    const now = world.clock.now();
    world.clock.advance(30 * 60_000);
    const { cloud } = world.account;
    const range = { from: now - HOUR_MS, to: now + DAY_MS };
    const series = await cloud.metrics(
      world.resource('aws_instance.ci'),
      ['cpu_percent', 'memory_used_percent'],
      range,
      3600,
    );
    expect(series.map(({ metric, points }) => [metric, points.map(({ t }) => t)])).toEqual([
      ['cpu_percent', [now - HOUR_MS]],
    ]);
    expect(Object.keys(cloud).sort()).toEqual(['liveAttributes', 'metrics', 'sizeHistory', 'tags']);
    expect(Object.keys(world.repo.forge).sort()).toEqual([
      'ensurePullRequest',
      'findPullRequest',
      'getPullRequest',
      'headCommit',
      'readFiles',
    ]);
    const live = await cloud.liveAttributes(world.resource(API));
    live!['instance_type'] = 'x';
    expect(await cloud.liveAttributes(world.resource(API))).toEqual({ instance_type: 'c6i.4xlarge' });
  });
});

describe('the pretend pipeline', () => {
  it('changes nothing while source and state agree', () => {
    expect(new SimWorld(shop).terraform.apply()).toEqual([]);
  });

  it('applies the merged source to every resource it feeds, but not what lifecycle ignores', async () => {
    const world = new SimWorld(shop);
    const main = world.repo.files.get('main.tf')!;
    world.repo.push({
      'terraform.tfvars': 'service_instance_type = "m6i.large"\n',
      'main.tf': main.replace('instance_type = "m6i.xlarge"', 'instance_type = "m6i.large"'),
    });
    expect(world.terraform.apply()).toEqual([
      'module.service["checkout"].aws_instance.this: instance_type m6i.xlarge -> m6i.large',
      'module.service["search"].aws_instance.this: instance_type m6i.xlarge -> m6i.large',
    ]);
    expect(await world.account.cloud.liveAttributes(world.resource('aws_instance.legacy'))).toEqual({
      instance_type: 'm6i.xlarge',
    });
  });

  it('merges by line and refuses conflicts', async () => {
    const world = new SimWorld(shop);
    const base = await world.repo.forge.headCommit();
    const locals = world.repo.files.get('locals.tf')!;
    const open = (branch: string, size: string) =>
      world.repo.forge.ensurePullRequest({
        branch,
        baseCommit: base,
        title: '',
        body: '',
        commitMessage: branch,
        files: new Map([['locals.tf', locals.replace('c6i.4xlarge', size)]]),
      });
    await open('a', 'c6i.2xlarge');
    await open('b', 'c6i.8xlarge');
    world.repo.push({ 'locals.tf': `${locals}# later\n` });
    world.repo.merge(1);
    expect(world.repo.files.get('locals.tf')).toBe(`${locals.replace('c6i.4xlarge', 'c6i.2xlarge')}# later\n`);
    expect(() => world.repo.merge(2)).toThrow('conflicts in locals.tf');
  });
});

/** Everyone cooperates: open pull requests are merged and applied, and an hour passes. */
function cooperate(world: SimWorld): void {
  for (const pull of world.repo.pulls) if (pull.state === 'open') world.repo.merge(pull.number);
  world.terraform.apply();
  world.clock.advance(HOUR_MS);
}

describe('the workflow, end to end', { timeout: 60_000 }, () => {
  it('refuses five resources for five different reasons and leaves their source alone', async () => {
    const world = new SimWorld(shop);
    const workflow = await simulatedWorkflow(world, store);
    await workflow.scan();
    expect(Object.fromEntries(store.refusals().map(({ address, code }) => [address, code]))).toEqual({
      'aws_instance.bastion': 'burstable',
      'aws_instance.cache': 'already-right-sized',
      'aws_instance.ci': 'missing-memory-metric',
      'aws_instance.legacy': 'ignored-by-lifecycle',
      'aws_instance.reports': 'untraceable-expression',
    });
    await workflow.advance();
    const touched = world.repo.pulls.flatMap((pull) => [...pull.request.files.values()]).join();
    expect(touched).toContain('"m6i.2xlarge" : "m6i.large"');
    expect(world.repo.pulls).toHaveLength(4);
  });

  it('verifies every change when the load stays the same', async () => {
    const world = new SimWorld(shop);
    const workflow = await simulatedWorkflow(world, store);
    await workflow.scan();
    for (let hour = 0; hour < 8 * 24; hour++) {
      await workflow.advance();
      cooperate(world);
    }
    expect(store.list().map(({ state }) => state)).toEqual(['verified', 'verified', 'verified', 'verified']);
    expect(history('aws_db_instance.orders')).toEqual(['proposed', 'pr_open', 'merged', 'watching', 'verified']);
    expect(world.repo.files.get('main.tf')).toMatch(/type {14}= "gp3"\n {2}iops {14}= 3000\n/);
    expect(await world.account.cloud.liveAttributes(world.resource('aws_ebs_volume.uploads'))).toEqual({
      type: 'gp3',
      iops: 3000,
      throughput: 125,
    });
    // The groups that shared a value moved together.
    expect(about('module.service["search"].aws_instance.this').recommendations).toHaveLength(2);
  });

  it('carries a root volume to verified, too', async () => {
    const type = 'aws_instance';
    const root_block_device = [
      { volume_id: 'vol-root', volume_type: 'gp2', volume_size: 500, iops: 1500, throughput: 0 },
    ];
    const attributes = { id: 'i-web', instance_type: 't3.large', root_block_device };
    const resources = [{ mode: 'managed', type, name: 'web', instances: [{ attributes }] }];
    const source = `resource "aws_instance" "web" {
  instance_type = "t3.large"

  root_block_device {
    volume_type = "gp2"
    volume_size = 500
  }
}
`;
    const volume = 'aws_instance.web.root_block_device[0]';
    const world = new SimWorld(
      { files: new Map([['main.tf', source]]), state: { version: 4, resources } },
      {
        load: {
          'aws_instance.web': { kind: 'ec2', cores: 0.1, memoryGiB: 1, networkMbps: 1, agent: true },
          [volume]: { kind: 'ebs', iops: 400, throughputMibps: 20 },
        },
      },
    );
    expect(world.terraform.apply()).toEqual([]);
    const workflow = await simulatedWorkflow(world, store);
    await workflow.scan();
    for (let hour = 0; hour < 8 * 24; hour++) {
      await workflow.advance();
      cooperate(world);
    }
    expect(history(volume)).toEqual(['proposed', 'pr_open', 'merged', 'watching', 'verified']);
    expect(world.resource(volume).attributes).toMatchObject({ type: 'gp3', iops: 3000, throughput: 125 });
  });

  it('reverts only the change whose load outgrew it, and does not suggest it again', async () => {
    const world = new SimWorld(shop);
    const workflow = await simulatedWorkflow(world, store);
    await workflow.scan();
    const normal = await weeklyPeak(world, API);
    for (let hour = 0; hour < 12 * 24; hour++) {
      if (hour === 3 * 24) world.account.grow(world.resource(API).id, 1.6);
      if (hour % 24 === 0) await workflow.scan();
      await workflow.advance();
      cooperate(world);
    }
    expect(history(API)).toEqual(['proposed', 'pr_open', 'merged', 'watching', 'regressed', 'revert_open', 'reverted']);
    expect(
      store
        .list()
        .map(({ state }) => state)
        .sort(),
    ).toEqual(['reverted', 'verified', 'verified', 'verified']);
    expect(world.repo.files.get('locals.tf')).toBe(shop.files.get('locals.tf'));
    expect((await weeklyPeak(world, API)) / normal).toBeCloseTo(1.6, 1);
    expect(world.repo.pulls).toHaveLength(5);
  });

  it('does not call a dead metric healthy', async () => {
    const world = new SimWorld(shop);
    const workflow = await simulatedWorkflow(world, store);
    await workflow.scan();
    for (let hour = 0; hour < 15 * 24; hour++) {
      await workflow.advance();
      cooperate(world);
      if (hour === 24) world.account.stopAgent(world.resource(API).id);
    }
    expect(about(API)).toMatchObject({ state: 'inconclusive', reason: expect.stringContaining('memory_used_percent') });
  });

  it('opens nothing in a dry run', async () => {
    const world = new SimWorld(shop);
    const workflow = await simulatedWorkflow(world, store, { options: { dryRun: true } });
    await workflow.scan();
    await workflow.advance();
    expect(store.list().map(({ state }) => state)).toEqual(['proposed', 'proposed', 'proposed', 'proposed']);
    expect(world.repo.pulls).toEqual([]);
  });
});

describe('crash and restart', { timeout: 60_000 }, () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'terratrim-sim-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('carries on from the same database when the answer to a pull request was lost', async () => {
    const world = new SimWorld(shop);
    const path = join(dir, 'changes.db');
    const { forge } = world.repo;
    let crashes = 0;
    /** The pull request is created, and the process dies before it learns the number. */
    const losing: Forge = {
      ...forge,
      ensurePullRequest: async (request: OpenPullRequest) => {
        const answer = await forge.ensurePullRequest(request);
        const first = world.repo.pulls.filter((pull) => pull.request.branch === request.branch).length === 1;
        if (first && !lost.has(request.branch)) {
          lost.add(request.branch);
          crashes++;
          throw new Error('killed');
        }
        return answer;
      },
    };
    const lost = new Set<string>();
    let disk = new SqliteChangeStore(path, { sync: false });
    const boot = () => simulatedWorkflow(world, disk, { forge: losing });
    let workflow = await boot();
    await workflow.scan();
    for (let hour = 0; hour < 10 * 24; hour++) {
      if (hour === 4 * 24) world.account.grow(world.resource(API).id, 1.6);
      const before = crashes;
      await workflow.advance();
      cooperate(world);
      if (crashes > before) {
        disk.close();
        disk = new SqliteChangeStore(path, { sync: false });
        workflow = await boot();
      }
    }
    const states = disk.list().map(({ state }) => state);
    disk.close();
    expect(crashes).toBe(5);
    expect(world.repo.pulls.map((pull) => pull.request.branch)).toHaveLength(5);
    expect(new Set(world.repo.pulls.map((pull) => pull.request.branch)).size).toBe(5);
    expect(states.sort()).toEqual(['reverted', 'verified', 'verified', 'verified']);
  });
});
