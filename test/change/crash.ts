import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadCatalog } from '../../src/aws/catalog.js';
import { ChangeEngine, LEASE_MS } from '../../src/change/engine.js';
import { SqliteChangeStore } from '../../src/change/store.js';
import { type ChangeState, TERMINAL_STATES } from '../../src/core/types.js';
import { config, HOUR, noCatalog, World } from './world.js';

let dir: string;
let files = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'terratrim-crash-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

export const freshPath = () => join(dir, `${files++}.db`);

class Killed extends Error {}

/** Dying around a read leaves the same world as dying before the next write, so only writes count as kill points. */
const READS = new Set(['get', 'list', 'ids', 'events', 'attempted', 'headCommit', 'readFiles', 'getPullRequest']);
const catalog = loadCatalog();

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
}

/** Runs until the change is finished, restarting on the same database whenever the process dies. */
async function live(scenario: Scenario, killAt: number) {
  const world = new World();
  if (scenario.regress) world.smallCpu = 99;
  const path = freshPath();
  const killer = new Killer(killAt);
  let store = new SqliteChangeStore(path, { sync: false });
  const start = (wrapped: boolean) => {
    const parts = {
      store: wrapped ? killer.wrap(store) : store,
      forge: wrapped ? killer.wrap(world.forge) : world.forge,
    };
    return new ChangeEngine({
      cloud: world.cloud,
      stateSource: world.stateSource,
      catalog: scenario.real ? catalog : noCatalog,
      clock: world.clock,
      config,
      steps: scenario.real ? {} : world.simpleSteps,
      ...parts,
    });
  };
  let engine = start(true);
  let restarted = false;
  let state: ChangeState | undefined;

  for (let tick = 0; tick < 60; tick++) {
    for (const run of [() => engine.scan(), () => engine.advance()]) {
      await run().catch((error: unknown) => {
        if (!killer.dead) throw error;
      });
      if (killer.dead && !restarted) {
        restarted = true;
        if (scenario.fastPeople) people(world);
        store.close();
        store = new SqliteChangeStore(path, { sync: false });
        engine = start(false);
        world.now += LEASE_MS;
      }
    }
    // Everything is recorded, and one more scan and tick must leave it alone.
    const settled = state !== undefined && TERMINAL_STATES.includes(state);
    state = store.list()[0]?.state;
    if (settled) break;
    people(world);
    world.now += 12 * HOUR;
  }
  const changes = store.list();
  const events = changes[0] ? store.events(changes[0].id).map(({ to }) => to) : [];
  store.close();
  return { world, killer, changes, events };
}

export function people(world: World): void {
  for (const pr of world.prs) if (pr.state === 'open') world.merge(pr.number);
  world.apply();
}

export const HAPPY = ['proposed', 'pr_open', 'merged', 'watching', 'verified'];
export const REVERT = ['proposed', 'pr_open', 'merged', 'watching', 'regressed', 'revert_open', 'reverted'];

/** Kills the process at every point of the scenario in turn, one fresh world each. */
export function killedAtEveryPoint(scenario: Scenario): void {
  it('ends with one pull request, one revert at most, and the right state', { timeout: 120_000 }, async () => {
    const clean = await live(scenario, -1);
    const points = clean.killer.points;
    expect(clean.events).toEqual(scenario.regress ? REVERT : HAPPY);
    // The kill points must include both sides of every effect, or this test proves nothing.
    for (const name of ['insert', 'saveRefusals', 'markAttempt', 'transition', 'ensurePullRequest', 'releaseLease']) {
      expect(points).toContain(`before ${name}`);
      expect(points).toContain(`after ${name}`);
    }

    for (let killAt = 0; killAt < points.length; killAt++) {
      const { world, killer, changes, events } = await live(scenario, killAt);
      const where = `killed at ${killAt}, ${points[killAt]}`;
      expect(killer.dead, where).toBe(true);
      expect(changes, where).toHaveLength(1);
      const { id } = changes[0]!;
      expect(
        world.prs.map((pr) => pr.request.branch),
        where,
      ).toEqual(scenario.regress ? [`terratrim/${id}`, `terratrim/${id}-revert`] : [`terratrim/${id}`]);
      expect(events, where).toEqual(scenario.regress ? REVERT : HAPPY);
      expect(world.head.files.get('main.tf'), where).toContain(scenario.regress ? 'm5.xlarge' : 'm5.large');
      expect(world.machines.get('web')?.type, where).toBe(scenario.regress ? 'm5.xlarge' : 'm5.large');
    }
  });
}
