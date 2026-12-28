import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Forge } from '../../src/core/ports.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { HAPPY, people, REVERT } from './crash.js';
import { HOUR, World, workflowFor } from './world.js';

describe('two processes on one database', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'terratrim-concurrent-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    { regress: false, brokenLease: false },
    { regress: true, brokenLease: false },
    { regress: false, brokenLease: true },
    { regress: true, brokenLease: true },
  ])('never duplicate work: regress=$regress brokenLease=$brokenLease', async ({ regress, brokenLease }) => {
    const world = new World();
    if (regress) world.smallCpu = 99;
    world.pause = () => new Promise((resolve) => setImmediate(resolve));
    const path = join(dir, 'changes.db');
    const stores = [new SqliteChangeStore(path, { sync: false }), new SqliteChangeStore(path, { sync: false })];
    if (brokenLease) for (const store of stores) store.acquireLease = () => true;
    let opened = 0;
    const ensure = world.forge.ensurePullRequest;
    const forge: Forge = world.forge;
    forge.ensurePullRequest = (request) => {
      opened++;
      return ensure(request);
    };
    const workflows = await Promise.all(stores.map((store) => workflowFor(world, store)));

    for (let tick = 0; tick < 12; tick++) {
      await Promise.all(workflows.map((workflow) => workflow.scan()));
      await Promise.all(workflows.map((workflow) => workflow.advance()));
      people(world);
      world.now += 6 * HOUR;
    }

    const [change, ...others] = stores[0]!.list();
    expect(others).toEqual([]);
    expect(stores[1]!.events(change!.id).map(({ to }) => to)).toEqual(regress ? REVERT : HAPPY);
    expect(world.prs).toHaveLength(regress ? 2 : 1);
    // Without the lease both really do reach the forge, and the shared branch name is what saves us.
    expect(opened).toBe((regress ? 2 : 1) * (brokenLease ? 2 : 1));
    for (const store of stores) store.close();
  });
});
