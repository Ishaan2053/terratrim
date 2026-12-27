import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChangeState } from '../core/lifecycle.js';
import type { ClaimedNotification, NotificationOutbox } from '../core/ports.js';
import { toEvent } from './event-row.js';

/** Works on the connection of `SqliteChangeStore`, which also creates the table. */
export class SqliteOutbox implements NotificationOutbox {
  readonly #db: DatabaseSync;
  readonly #states: readonly ChangeState[];

  constructor(db: DatabaseSync, states: readonly ChangeState[] = []) {
    this.#db = db;
    this.#states = states;
  }

  /** Must run in the transaction that moves the change. `event` is the row that describes the move. */
  record(event: number, to: ChangeState, at: number): void {
    if (!this.#states.includes(to)) return;
    this.#db
      .prepare('INSERT INTO notifications (id, event, next_attempt_at) VALUES (?, ?, ?)')
      .run(randomUUID(), event, at);
  }

  claim(now: number, until: number): ClaimedNotification | null {
    const claimed = this.#db
      .prepare(
        `UPDATE notifications SET attempts = attempts + 1, next_attempt_at = ?
         WHERE id = (SELECT id FROM notifications WHERE given_up_at IS NULL AND next_attempt_at <= ?
                     ORDER BY next_attempt_at, event LIMIT 1)
         RETURNING id, event, attempts`,
      )
      .get(until, now);
    if (!claimed) return null;
    const event = this.#db.prepare('SELECT * FROM events WHERE seq = ?').get(claimed['event'] ?? null);
    return { id: String(claimed['id']), attempt: Number(claimed['attempts']), event: toEvent(event) };
  }

  delivered(id: string): void {
    this.#db.prepare('DELETE FROM notifications WHERE id = ?').run(id);
  }

  postpone(id: string, until: number): void {
    this.#db.prepare('UPDATE notifications SET next_attempt_at = ? WHERE id = ?').run(until, id);
  }

  giveUp(id: string, at: number): void {
    this.#db.prepare('UPDATE notifications SET given_up_at = ? WHERE id = ?').run(at, id);
  }

  counts(): { pending: number; givenUp: number } {
    const row = this.#db.prepare('SELECT count(*) AS total, count(given_up_at) AS given_up FROM notifications').get();
    const givenUp = Number(row?.['given_up']);
    return { pending: Number(row?.['total']) - givenUp, givenUp };
  }
}
