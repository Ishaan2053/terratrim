import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { change } from '../changes/sample.js';

let dir: string;
let path: string;
let store: SqliteChangeStore;
const open = (notify?: ['pr_open']) => new SqliteChangeStore(path, notify ? { notify } : {});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'terratrim-outbox-'));
  path = join(dir, 'test.db');
  store = open(['pr_open']);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
const move = (id = 'abc') => {
  store.insert(change({ id }));
  return store.transition(id, 'proposed', 'pr_open', 'Opened', 5);
};

it('records only the moves that were asked for, and only if they happened', () => {
  move();
  expect(store.transition('abc', 'proposed', 'pr_open', 'again', 6)).toBe(false);
  store.note('abc', 'pr_open', 'still open', 6);
  store.transition('abc', 'pr_open', 'merged', 'Merged', 7);
  expect(store.outbox.counts()).toEqual({ pending: 1, givenUp: 0 });
  expect(store.outbox.claim(5, 10)).toEqual({
    id: expect.stringMatching(/^[\da-f-]{36}$/),
    attempt: 1,
    event: { changeId: 'abc', at: 5, from: 'proposed', to: 'pr_open', reason: 'Opened' },
  });
});

it('records nothing unless it was asked to', () => {
  store.close();
  store = open();
  move();
  expect(store.outbox.counts()).toEqual({ pending: 0, givenUp: 0 });
});

it('moves the change and records the notification together, or neither', () => {
  const other = new DatabaseSync(path);
  other.exec(`CREATE TRIGGER full BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  other.close();
  expect(() => move()).toThrow('disk full');
  expect(store.get('abc')?.state).toBe('proposed');
  expect(store.events('abc')).toHaveLength(1);
});

it('gives a notification to one caller at a time, and again if nothing is heard, also after a restart', () => {
  move();
  const first = store.outbox.claim(5, 100);
  expect(store.outbox.claim(99, 200)).toBeNull();
  store.close();
  store = open();
  const second = store.outbox.claim(100, 200);
  expect(second).toEqual({ ...first, attempt: 2 });
  store.outbox.postpone(second!.id, 150);
  expect(store.outbox.claim(149, 200)).toBeNull();
  expect(store.outbox.claim(150, 200)?.attempt).toBe(3);
  store.outbox.delivered(first!.id);
  expect(store.outbox.claim(1000, 2000)).toBeNull();
  expect(store.outbox.counts()).toEqual({ pending: 0, givenUp: 0 });
});

it('remembers what was given up, but does not offer it again', () => {
  move('a');
  move('b');
  const { id } = store.outbox.claim(5, 6)!;
  store.outbox.giveUp(id, 7);
  expect(store.outbox.claim(8, 9)?.event.changeId).toBe('b');
  expect(store.outbox.claim(10, 11)?.event.changeId).toBe('b');
  expect(store.outbox.counts()).toEqual({ pending: 1, givenUp: 1 });
});
