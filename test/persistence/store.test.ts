import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ChangeState, LIFECYCLE, TERMINAL_STATES } from '../../src/core/lifecycle.js';
import { type Change, METRIC_NAMES } from '../../src/core/types.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { keyOf } from '../../src/terraform/addresses.js';
import { change } from '../changes/sample.js';

let dir: string;
let path: string;
let store: SqliteChangeStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'terratrim-store-'));
  path = join(dir, 'nested', 'test.db');
  store = new SqliteChangeStore(path);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function sql(statement: string): void {
  const db = new DatabaseSync(path);
  db.exec(statement);
  db.close();
}

describe('SqliteChangeStore', () => {
  it('returns exactly what was stored, also after a restart', () => {
    const original = change({ reason: 'because' });
    expect(store.insert(original)).toBe(true);
    store.close();
    store = new SqliteChangeStore(path);
    expect(store.get(original.id)).toEqual(original);
    expect(store.events(original.id)).toEqual([
      { changeId: original.id, at: 1000, from: null, to: 'proposed', reason: 'because' },
    ]);
    expect(store.get('nope')).toBeNull();
  });

  it('takes a guard on every metric there is', () => {
    const [item] = change().recommendations;
    const guards = METRIC_NAMES.map((metric) => ({ ...item!.guards[0]!, metric }));
    const original = change({ recommendations: [{ ...item!, guards }] });
    store.insert(original);
    expect(store.get(original.id)).toEqual(original);
  });

  it('ignores a second insert of the same id', () => {
    store.insert(change({ baseCommit: 'first' }));
    expect(store.insert(change({ baseCommit: 'second' }))).toBe(false);
    expect(store.get('abc')?.baseCommit).toBe('first');
    expect(store.events('abc')).toHaveLength(1);
  });

  it('allows exactly the documented lifecycle', () => {
    const states = Object.keys(LIFECYCLE) as ChangeState[];
    const allowed = states.flatMap((from) => {
      return states
        .filter((to) => {
          const id = `${from}-${to}`;
          store.insert(change({ id, state: from }));
          try {
            return store.transition(id, from, to, 'r', 2000);
          } catch {
            expect(store.get(id)?.state).toBe(from);
            expect(store.events(id)).toHaveLength(1);
            return false;
          }
        })
        .map((to) => `${from} ${to}`);
    });
    expect(allowed.sort()).toEqual(
      [
        'proposed pr_open',
        'pr_open merged',
        'pr_open closed',
        'merged watching',
        'merged stalled',
        'merged superseded',
        'merged regressed',
        'merged reverted',
        'watching verified',
        'watching regressed',
        'watching inconclusive',
        'watching superseded',
        'watching reverted',
        'regressed revert_open',
        'regressed reverted',
        'regressed superseded',
        'revert_open reverted',
        'revert_open revert_closed',
        'closed pr_open',
        'closed merged',
        'revert_closed revert_open',
        'revert_closed reverted',
      ].sort(),
    );
    // The last two can only be taken up again by people.
    expect([...TERMINAL_STATES].sort()).toEqual(
      ['stalled', 'verified', 'inconclusive', 'superseded', 'reverted', 'closed', 'revert_closed'].sort(),
    );
  });

  it('pages through changes, also when they move or disappear in between', () => {
    const ids = ['c', 'a', 'e', 'b', 'd'];
    ids.forEach((id, index) => {
      store.insert(change({ id, state: 'proposed', createdAt: index < 3 ? 1 : 2 }));
    });
    const first = store.page(['proposed'], 2);
    expect(first.ids).toEqual(['c', 'a']);
    store.transition('c', 'proposed', 'pr_open', 'r', 3);
    store.withdraw('a');
    const second = store.page(['proposed'], 2, first.next!);
    expect(second.ids).toEqual(['e', 'b']);
    expect(store.page(['proposed'], 1, second.next!)).toEqual({ ids: ['d'], next: null });
    expect(store.page(['closed'], 2)).toEqual({ ids: [], next: null });
  });

  it('moves only from the expected state and patches only the given fields', () => {
    store.insert(change());
    expect(store.transition('abc', 'proposed', 'pr_open', 'opened', 2000, { prNumber: 7 })).toBe(true);
    expect(store.transition('abc', 'proposed', 'pr_open', 'again', 3000, { prNumber: 8 })).toBe(false);
    expect(store.transition('missing', 'proposed', 'pr_open', 'x', 3000)).toBe(false);
    store.transition('abc', 'pr_open', 'merged', 'merged', 4000, { mergeCommit: 'm1' });
    expect(store.get('abc')).toMatchObject({ prNumber: 7, mergeCommit: 'm1', deployedAt: null, updatedAt: 4000 });
    expect(store.events('abc').map(({ to }) => to)).toEqual(['proposed', 'pr_open', 'merged']);
  });

  it('refuses to store a number JSON cannot hold', () => {
    const bad = change();
    bad.recommendations[0]!.monthlySavingUsd = Number.NaN;
    expect(() => store.insert(bad)).toThrow();
    expect(store.list()).toEqual([]);
  });

  it('names the row that is unreadable and still lists the ids of the others', () => {
    store.insert(change({ id: 'good' }));
    store.insert(change({ id: 'bad' }));
    sql(`UPDATE changes SET plan = '{"edits":[{"file":1}]}' WHERE id = 'bad'`);
    expect(() => store.get('bad')).toThrow(/bad is unreadable/);
    expect(store.get('good')?.id).toBe('good');
    expect(store.ids(['proposed'])).toEqual(['good', 'bad']);
  });

  it('lists by state, oldest first', () => {
    const rows: Partial<Change>[] = [
      { id: 'b', createdAt: 2 },
      { id: 'a', createdAt: 1 },
      { id: 'c', createdAt: 3, state: 'closed' },
    ];
    for (const row of rows) store.insert(change(row));
    expect(store.list({ states: ['proposed'] }).map(({ id }) => id)).toEqual(['a', 'b']);
    expect(store.list({ states: [] })).toEqual([]);
    expect(store.list().map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  });

  it('forgets an attempt once the state moves on, and never withdraws an attempted change', () => {
    store.insert(change());
    expect(store.attempted('abc')).toBe(false);
    expect(store.markAttempt('abc', 'regressed')).toBe(false);
    expect(store.markAttempt('abc', 'proposed')).toBe(true);
    expect(store.attempted('abc')).toBe(true);
    expect(store.withdraw('abc')).toBe(false);
    store.transition('abc', 'proposed', 'pr_open', 'r', 1);
    expect(store.attempted('abc')).toBe(false);
  });

  it('records a note once and leaves the age of the evidence alone', () => {
    store.insert(change());
    expect(store.note('abc', 'proposed', 'hm', 5000)).toBe(true);
    expect(store.note('abc', 'proposed', 'hm', 6000)).toBe(false);
    expect(store.note('abc', 'pr_open', 'other', 6000)).toBe(false);
    expect(store.get('abc')).toMatchObject({ reason: 'hm', updatedAt: 1000 });
    expect(store.events('abc')).toHaveLength(2);
  });

  it('replaces the refusals of the previous scan', () => {
    store.saveRefusals([{ address: 'a', code: 'drift', detail: 'x' }], 1);
    const next = [
      { address: 'z', code: 'burstable', detail: 'y' },
      { address: 'b', code: 'no-saving', detail: 'z' },
    ] as const;
    store.saveRefusals(next, 2);
    expect(store.refusals()).toEqual(next);
  });

  it('gives the lease to one owner until it expires or is released', () => {
    const other = new SqliteChangeStore(path);
    expect(store.acquireLease('a', 0, 100)).toBe(true);
    expect(other.acquireLease('b', 99, 100)).toBe(false);
    expect(store.acquireLease('a', 50, 100)).toBe(true);
    expect(other.acquireLease('b', 100, 100)).toBe(false);
    expect(other.acquireLease('b', 150, 100)).toBe(true);
    store.releaseLease('a');
    expect(store.acquireLease('a', 151, 100)).toBe(false);
    other.releaseLease('b');
    expect(store.acquireLease('a', 152, 100)).toBe(true);
    other.close();
  });

  it('gives up a branch once, and starts afresh in the next state', () => {
    store.insert(change());
    store.markAttempt('abc', 'proposed');
    expect(store.abandonedBranches('abc')).toBe(0);
    expect(store.abandonBranch('abc', 'regressed', 0)).toBe(false);
    expect(store.abandonBranch('abc', 'proposed', 0)).toBe(true);
    expect(store.abandonBranch('abc', 'proposed', 0)).toBe(false);
    expect(store.abandonedBranches('abc')).toBe(1);
    expect(store.attempted('abc')).toBe(false);
    store.transition('abc', 'proposed', 'pr_open', 'r', 1);
    expect(store.abandonedBranches('abc')).toBe(0);
  });

  it('withdraws an attempted change only on the branch that was looked up', () => {
    store.insert(change());
    store.markAttempt('abc', 'proposed');
    store.abandonBranch('abc', 'proposed', 0);
    store.markAttempt('abc', 'proposed');
    expect(store.withdrawAttempted('abc', 0)).toBe(false);
    expect(store.withdrawAttempted('abc', 1)).toBe(true);
    expect(store.get('abc')).toBeNull();
    store.insert(change({ state: 'pr_open' }));
    expect(store.withdrawAttempted('abc', 0)).toBe(false);
  });

  it('keeps what is known about each resource, as long as the change is in the given state', () => {
    const a = { key: 'a', resourceId: 'i-1', deployedAt: 1, runningSince: 2, missingSince: null, rolledBack: true };
    const b = { key: 'b', resourceId: null, deployedAt: null, runningSince: null, missingSince: 3, rolledBack: false };
    store.insert(change({ state: 'merged' }));
    expect(store.deployments('abc')).toEqual([]);
    store.saveDeployments('abc', 'merged', [a, b]);
    store.saveDeployments('abc', 'merged', [{ ...b, missingSince: null }]);
    store.saveDeployments('abc', 'watching', [{ ...a, deployedAt: 9 }]);
    expect(store.deployments('abc')).toEqual([a, { ...b, missingSince: null }]);
  });

  /** The table as versions 3 had it, with one row per address. */
  const THIRD_VERSION = `DROP TABLE notifications;
    DROP TABLE deployments;
    CREATE TABLE deployments (
      change_id TEXT NOT NULL REFERENCES changes (id) ON DELETE CASCADE,
      address TEXT NOT NULL,
      resource_id TEXT,
      deployed_at INTEGER,
      running_since INTEGER,
      missing_since INTEGER,
      PRIMARY KEY (change_id, address)
    ) STRICT;
    PRAGMA user_version = 3;`;

  it('keeps deployments in an upgrade, and gives a shared address to the resource that was seen last', () => {
    const [item] = change().recommendations;
    const twin = { ...item!, resource: { ...item!.resource, id: 'i-2' } };
    store.insert(change({ id: 'replaced', state: 'watching' }));
    store.insert(change({ id: 'twins', state: 'watching', recommendations: [item!, twin] }));
    store.close();
    sql(`${THIRD_VERSION}
      INSERT INTO deployments SELECT id, 'module.api["eu"].aws_instance.web[0]', 'i-2', 1, 2, 3 FROM changes;`);
    store = new SqliteChangeStore(path);
    const seen = { resourceId: 'i-2', deployedAt: 1, runningSince: 2, missingSince: 3, rolledBack: false };
    expect(store.deployments('replaced')).toEqual([{ key: keyOf(item!.resource), ...seen }]);
    expect(store.deployments('twins')).toEqual([{ key: keyOf(twin.resource), ...seen }]);
  });

  const FIRST_VERSION =
    'DROP TABLE notifications; DROP TABLE deployments; ALTER TABLE changes DROP COLUMN abandoned_branches; PRAGMA user_version = 1;';

  it('upgrades a database of the first version without losing anything', () => {
    store.insert(change());
    store.close();
    sql(FIRST_VERSION);
    store = new SqliteChangeStore(path);
    expect(store.get('abc')).toEqual(change());
    expect(store.abandonedBranches('abc')).toBe(0);
  });

  it('carries the running watches over in an upgrade, past rows it cannot read', () => {
    store.insert(change({ id: 'watched', state: 'watching', deployedAt: 7000 }));
    store.insert(change({ id: 'merged', state: 'merged' }));
    for (const id of ['broken', 'odd']) store.insert(change({ id, state: 'watching', deployedAt: 1 }));
    store.close();
    sql(`UPDATE changes SET recommendations = '[{' WHERE id = 'broken';
      UPDATE changes SET recommendations = '[{"resource":{"address":5}},{},3]' WHERE id = 'odd'; ${FIRST_VERSION}`);
    store = new SqliteChangeStore(path);
    const key = keyOf(change().recommendations[0]!.resource);
    expect(store.deployments('watched')).toEqual([
      { key, resourceId: 'i-1', deployedAt: 7000, runningSince: 7000, missingSince: null, rolledBack: false },
    ]);
    for (const id of ['merged', 'broken']) expect(store.deployments(id)).toEqual([]);
  });

  it('waits for another process that is creating the same database', async () => {
    // In a thread, because opening blocks this one.
    const other = new Worker(
      `const { DatabaseSync } = require('node:sqlite');
       const { parentPort, workerData } = require('node:worker_threads');
       const db = new DatabaseSync(workerData);
       db.exec('BEGIN IMMEDIATE');
       parentPort.postMessage('locked');
       setTimeout(() => db.close(), 200);`,
      { eval: true, workerData: join(dir, 'new.db') },
    );
    await once(other, 'message');
    const store = new SqliteChangeStore(join(dir, 'new.db'));
    expect(store.list()).toEqual([]);
    store.close();
    await once(other, 'exit');
  });

  it('refuses a database written by a newer version', () => {
    store.close();
    sql('PRAGMA user_version = 99');
    expect(() => new SqliteChangeStore(path)).toThrow(/newer/);
    sql('PRAGMA user_version = 5');
    store = new SqliteChangeStore(path);
  });
});
