import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { LEASE_MS } from '../../src/changes/workflow-lease.js';
import { loadConfig } from '../../src/configuration/config.js';
import { type ChangeState, TERMINAL_STATES } from '../../src/core/lifecycle.js';
import type { Change } from '../../src/core/types.js';
import type { Notification } from '../../src/notifications/notification.js';
import { NotificationDelivery } from '../../src/notifications/notification-delivery.service.js';
import type { WebhookClient } from '../../src/notifications/webhook-client.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { createWorkflow } from '../support/workflow.js';
import { config, HOUR, portsOf, simplified, World } from './world.js';

const appConfig = loadConfig({}, import.meta.dirname);
const NOTIFIED: readonly ChangeState[] = appConfig.webhookStates;

/**
 * A database that keeps what was committed, like a file, for as long as `keeper` is open. Creating thousands of files was most
 * of the time of these tests. That a file survives a restart is tested in `test/persistence` and `test/sim`.
 */
function memoryDisk() {
  const path = `file:${randomUUID()}?mode=memory&cache=shared`;
  return { path, keeper: new DatabaseSync(path) };
}

class Killed extends Error {}

/** Dying around a read leaves the same world as dying before the next write, so only writes count as kill points. */
const READS = new Set([
  'get',
  'list',
  'ids',
  'events',
  'attempted',
  'abandonedBranches',
  'deployments',
  'findPullRequest',
  'headCommit',
  'readFiles',
  'getPullRequest',
]);

/** Dies at one numbered point. From then on every call throws, as nothing runs after a process is gone. */
class Killer {
  points: string[] = [];
  dead = false;

  constructor(private readonly killAt: number) {}

  wrap<T extends object>(target: T): T {
    return new Proxy(target, {
      get: (object, key) => {
        const member: unknown = Reflect.get(object, key, object);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => {
          this.reach(`before ${String(key)}`);
          const result: unknown = member.apply(object, args);
          if (!(result instanceof Promise)) {
            this.reach(`after ${String(key)}`);
            return result;
          }
          return result.then((value: unknown) => {
            this.reach(`after ${String(key)}`);
            return value;
          });
        };
      },
    });
  }

  /** A kill point inside a call that has two effects. */
  at(name: string): void {
    this.reach(`during ${name}`);
  }

  private reach(point: string): void {
    if (this.dead) throw new Killed();
    if (READS.has(point.split(' ')[1]!)) return;
    this.points.push(point);
    if (this.points.length - 1 === this.killAt) {
      this.dead = true;
      throw new Killed();
    }
  }
}

export interface Scenario {
  regress: boolean;
  /** People merge and deploy while the process is down, before it can record what it did. */
  fastPeople: boolean;
  real: boolean;
  /** While the process is down, someone edits the same file, so whatever it left on a branch is out of date. */
  colleague?: boolean;
  /** Branches that already exist without a pull request and hold something else. */
  leftovers?: string[];
}

/** A world and what happens in it after each tick, going by the state the database had then. */
export interface Story {
  world: World;
  act(state: ChangeState | undefined): void;
}

function storyOf({ regress }: Scenario): Story {
  const world = new World();
  if (regress) world.smallCpu = 99;
  return { world, act: () => people(world) };
}

/** Runs until the change is finished, restarting on the same database whenever the process dies. */
async function live(scenario: Scenario, killAt: number, { world, act }: Story = storyOf(scenario)) {
  const { path, keeper } = memoryDisk();
  const killer = new Killer(killAt);
  const open = () => new SqliteChangeStore(path, { sync: false, notify: NOTIFIED });
  let store = open();
  /** What the receiver got. It outlives the process, like the world. */
  const received: Notification[] = [];
  const receiver: Pick<WebhookClient, 'send'> = {
    send: async (notification) => {
      received.push(notification);
    },
  };
  const deliveryOf = (wrapped: boolean) => {
    const wrap = <T extends object>(target: T) => (wrapped ? killer.wrap(target) : target);
    const client = wrap(receiver) as WebhookClient;
    return new NotificationDelivery(wrap(store.outbox), wrap(store), world.clock, appConfig, client);
  };
  for (const branch of scenario.leftovers ?? []) world.branches.set(branch, new Map([['main.tf', '# something else']]));
  world.betweenBranchAndPr = () => killer.at('ensurePullRequest');
  // Inside the transaction that moves a change, where throwing undoes as much as dying would.
  const { outbox } = store;
  const record = outbox.record.bind(outbox);
  outbox.record = (...move) => {
    killer.at('transition');
    record(...move);
  };
  const start = (wrapped: boolean) => {
    const ports = portsOf(world, store);
    return createWorkflow(
      wrapped ? { ...ports, store: killer.wrap(ports.store), forge: killer.wrap(ports.forge) } : ports,
      // The real rules find a second, smaller saving once the first is verified. That one is not what is killed here.
      scenario.real ? { ...config, minMonthlySavingUsd: 20 } : config,
      [],
      scenario.real ? undefined : simplified(world),
    );
  };
  let workflow = await start(true);
  let delivery = deliveryOf(true);
  let restarted = false;
  let state: ChangeState | undefined;

  for (let tick = 0; tick < 60; tick++) {
    let died = false;
    for (const run of [() => workflow.scan(), () => workflow.advance(), () => delivery.deliver()]) {
      await run().catch((error: unknown) => {
        if (!killer.dead) throw error;
      });
      if (killer.dead && !restarted) {
        restarted = true;
        died = true;
        if (scenario.fastPeople) people(world);
        store.close();
        store = open();
        if (scenario.colleague) world.commit({ 'main.tf': `# a note\n${world.head.files.get('main.tf')}` });
        world.betweenBranchAndPr = () => {};
        workflow = await start(false);
        delivery = deliveryOf(false);
        world.now += LEASE_MS;
      }
    }
    // Everything is recorded, and one more undisturbed scan and tick must leave it alone.
    const before = state;
    // The oldest that is not finished, if there are several.
    const all = store.list().map((change) => change.state);
    state = all.find((other) => !finished(other)) ?? all[0];
    if (tick > 0 && !died && finished(before) && finished(state)) break;
    act(state);
    world.now += 12 * HOUR;
  }
  const changes = store.list();
  // Planning again is recorded as a move from proposed to proposed.
  const events = (changes[0] ? store.events(changes[0].id) : [])
    .filter(({ from, to }) => from !== to)
    .map(({ to }) => to);
  const announced = changes
    .flatMap(({ id }) => store.events(id))
    .filter(({ from, to }) => from !== to && NOTIFIED.includes(to))
    .sort((a, b) => a.at - b.at);
  const { pending } = store.outbox.counts();
  store.close();
  keeper.close();
  return { world, killer, changes, events, notifications: { received, announced, pending } };
}

/** Every move that should be announced was received, and what was received twice can be told by its id. */
function expectNotified(
  { received, announced, pending }: Awaited<ReturnType<typeof live>>['notifications'],
  where: string,
) {
  const distinct = [...new Map(received.map((notification) => [notification.id, notification])).values()];
  expect(
    distinct.map(({ changeId, state, at }) => ({ changeId, state, at })),
    where,
  ).toEqual(announced.map(({ changeId, to, at }) => ({ changeId, state: to, at })));
  // Only one process died, so at most one notification was sent without being recorded as delivered.
  expect(received.length - distinct.length, where).toBeLessThanOrEqual(1);
  expect(pending, where).toBe(0);
}

/** Also if the change has been dropped. */
const finished = (state: ChangeState | undefined) => state === undefined || TERMINAL_STATES.includes(state);

export function people(world: World): void {
  for (const pr of world.prs) if (pr.state === 'open') world.merge(pr.number);
  world.apply();
}

export const HAPPY = ['proposed', 'pr_open', 'merged', 'watching', 'verified'];
export const REVERT = ['proposed', 'pr_open', 'merged', 'watching', 'regressed', 'revert_open', 'reverted'];

const COMMON = [
  'insert',
  'saveRefusals',
  'markAttempt',
  'transition',
  'ensurePullRequest',
  'saveDeployments',
  'releaseLease',
  'claim',
  'send',
  'delivered',
];

/** Kills the process at every point of the scenario in turn, one fresh world each. */
export function killedAtEveryPoint(scenario: Scenario): void {
  it('ends with one pull request, one revert at most, and the right state', { timeout: 120_000 }, async () => {
    const clean = await live(scenario, -1);
    const points = clean.killer.points;
    expect(clean.events).toEqual(scenario.regress ? REVERT : HAPPY);
    // The kill points must include both sides of every effect, or this test proves nothing.
    for (const name of [...COMMON, ...(scenario.leftovers ? ['abandonBranch'] : [])]) {
      expect(points).toContain(`before ${name}`);
      expect(points).toContain(`after ${name}`);
    }
    expect(points).toContain('during ensurePullRequest');
    expect(points).toContain('during transition');

    expectNotified(clean.notifications, 'not killed');

    let abandoned = 0;
    let repeated = 0;
    for (let killAt = 0; killAt < points.length; killAt++) {
      const { world, killer, changes, events, notifications } = await live(scenario, killAt);
      const where = `killed at ${killAt}, ${points[killAt]}`;
      expectNotified(notifications, where);
      repeated += notifications.received.length - notifications.announced.length;
      expect(killer.dead, where).toBe(true);
      expect(changes, where).toHaveLength(1);
      const { id } = changes[0]!;
      const branches = world.prs.map((pr) => pr.request.branch);
      const wanted = scenario.regress ? [`terratrim/${id}`, `terratrim/${id}-revert`] : [`terratrim/${id}`];
      if (scenario.colleague) {
        // Which branches had to be given up depends on where it died, but never how many pull requests there are.
        expect(
          branches.map((branch) => branch.replace(/-2$/, '')),
          where,
        ).toEqual(wanted);
        abandoned += branches.filter((branch) => branch.endsWith('-2')).length;
      } else {
        expect(branches, where).toEqual(scenario.leftovers ? wanted.map((branch) => `${branch}-2`) : wanted);
      }
      expect(events, where).toEqual(scenario.regress ? REVERT : HAPPY);
      expect(world.head.files.get('main.tf'), where).toContain(scenario.regress ? 'm5.xlarge' : 'm5.large');
      expect(world.machines.get('web')?.type, where).toBe(scenario.regress ? 'm5.xlarge' : 'm5.large');
    }
    // Dying between sending and recording has to repeat the notification, or the kill points missed that gap.
    expect(repeated).toBeGreaterThan(0);
    if (scenario.colleague) expect(abandoned).toBeGreaterThan(0);
  });
}

/** Kills the process at every point of a story, and checks each world it leaves behind. */
export async function survives(
  tell: () => Story,
  effects: string[],
  check: (end: { world: World; changes: Change[]; events: ChangeState[] }, where: string) => void,
): Promise<void> {
  const scenario = { regress: false, fastPeople: false, real: false };
  const clean = await live(scenario, -1, tell());
  check(clean, 'not killed');
  expectNotified(clean.notifications, 'not killed');
  const { points } = clean.killer;
  for (const name of effects) expect(points).toEqual(expect.arrayContaining([`before ${name}`, `after ${name}`]));
  for (let killAt = 0; killAt < points.length; killAt++) {
    const end = await live(scenario, killAt, tell());
    const where = `killed at ${killAt}, ${points[killAt]}`;
    expect(end.killer.dead, where).toBe(true);
    check(end, where);
    expectNotified(end.notifications, where);
  }
}

/** The id does not depend on anything that happens later, so one clean run tells which branches will be asked for. */
export async function leftoversOf(scenario: Scenario): Promise<string[]> {
  const { world } = await live(scenario, -1);
  return world.prs.map((pr) => pr.request.branch);
}
