import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIFECYCLE, SqliteChangeStore } from '../../src/change/store.js';
import { type Change, type ChangeState, TERMINAL_STATES } from '../../src/core/types.js';
import { change } from './sample.js';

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
        'watching verified',
        'watching regressed',
        'watching inconclusive',
        'watching superseded',
        'regressed revert_open',
        'regressed reverted',
        'regressed superseded',
        'revert_open reverted',
        'revert_open revert_closed',
      ].sort(),
    );
    expect(states.filter((state) => LIFECYCLE[state].length === 0).sort()).toEqual([...TERMINAL_STATES].sort());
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

  it('refuses a database written by a newer version', () => {
    store.close();
    sql('PRAGMA user_version = 99');
    expect(() => new SqliteChangeStore(path)).toThrow(/newer/);
    sql('PRAGMA user_version = 1');
    store = new SqliteChangeStore(path);
  });
});
