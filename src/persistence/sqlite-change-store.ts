import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { OnApplicationShutdown } from '@nestjs/common';
import { z } from 'zod';
import { type ChangeState, LIFECYCLE, STATES } from '../core/lifecycle.js';
import type { ChangeIdPage, ChangePatch, ChangePosition, ChangeStore, Replan } from '../core/ports.js';
import {
  type Change,
  type ChangeEvent,
  type Deployment,
  METRIC_NAMES,
  type PlannedEdit,
  REFUSAL_CODES,
  RESOURCE_KINDS,
  type Recommendation,
  type Refusal,
} from '../core/types.js';
import { toEvent } from './event-row.js';
import { SqliteOutbox } from './sqlite-outbox.js';

const MIGRATIONS = [
  `CREATE TABLE changes (
     id TEXT PRIMARY KEY,
     state TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     base_commit TEXT NOT NULL,
     recommendations TEXT NOT NULL,
     plan TEXT NOT NULL,
     pr_number INTEGER,
     merge_commit TEXT,
     deployed_at INTEGER,
     revert_pr_number INTEGER,
     reason TEXT,
     attempted_in TEXT
   ) STRICT;
   CREATE INDEX changes_by_state ON changes (state);
   CREATE TABLE events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     change_id TEXT NOT NULL REFERENCES changes (id) ON DELETE CASCADE,
     at INTEGER NOT NULL,
     from_state TEXT,
     to_state TEXT NOT NULL,
     reason TEXT NOT NULL
   ) STRICT;
   CREATE INDEX events_by_change ON events (change_id, seq);
   CREATE TABLE refusals (
     position INTEGER PRIMARY KEY,
     address TEXT NOT NULL,
     code TEXT NOT NULL,
     detail TEXT NOT NULL,
     at INTEGER NOT NULL
   ) STRICT;
   CREATE TABLE lease (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     owner TEXT NOT NULL,
     expires_at INTEGER NOT NULL
   ) STRICT;`,
  'ALTER TABLE changes ADD COLUMN abandoned_branches INTEGER NOT NULL DEFAULT 0;',
  // Changes that are already deployed keep the time their watch started. An unreadable row must not stop the upgrade.
  `CREATE TABLE deployments (
     change_id TEXT NOT NULL REFERENCES changes (id) ON DELETE CASCADE,
     address TEXT NOT NULL,
     resource_id TEXT,
     deployed_at INTEGER,
     running_since INTEGER,
     missing_since INTEGER,
     PRIMARY KEY (change_id, address)
   ) STRICT;
   INSERT OR IGNORE INTO deployments (change_id, address, resource_id, deployed_at, running_since)
     SELECT changes.id, item.value ->> '$.resource.address', item.value ->> '$.resource.id', deployed_at, deployed_at
     FROM changes, json_each(CASE WHEN json_valid(recommendations) THEN recommendations ELSE '[]' END) AS item
     WHERE state IN ('watching', 'regressed') AND deployed_at IS NOT NULL;`,
  // One row per resource and not per address, which workspaces share. A row they shared belongs to the one seen last, and
  // the others start a new watch. The key has to equal `keyOf` in terraform/addresses.ts.
  `ALTER TABLE deployments RENAME TO old_deployments;
   CREATE TABLE deployments (
     change_id TEXT NOT NULL REFERENCES changes (id) ON DELETE CASCADE,
     resource_key TEXT NOT NULL,
     resource_id TEXT,
     deployed_at INTEGER,
     running_since INTEGER,
     missing_since INTEGER,
     rolled_back INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (change_id, resource_key)
   ) STRICT;
   WITH resources AS (
     SELECT changes.id AS change_id, item.value ->> '$.resource.address' AS address,
       item.value ->> '$.resource.region' AS region, item.value ->> '$.resource.id' AS id
     FROM changes, json_each(CASE WHEN json_valid(recommendations) THEN recommendations ELSE '[]' END) AS item
   ), counted AS (
     SELECT *, count(*) OVER (PARTITION BY change_id, address) AS sharing FROM resources
   )
   INSERT OR IGNORE INTO deployments (change_id, resource_key, resource_id, deployed_at, running_since, missing_since)
     SELECT change_id, json_array(address, region, id), resource_id, deployed_at, running_since, missing_since
     FROM old_deployments JOIN counted USING (change_id, address)
     WHERE sharing = 1 OR resource_id = id;
   DROP TABLE old_deployments;`,
  // A delivered notification is deleted. One that was given up stays, to be counted.
  `CREATE TABLE notifications (
     id TEXT PRIMARY KEY,
     event INTEGER NOT NULL UNIQUE REFERENCES events (seq) ON DELETE CASCADE,
     attempts INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL,
     given_up_at INTEGER
   ) STRICT;`,
];

const BUSY_TIMEOUT_MS = 5_000;
const SQLITE_BUSY = 5;

const stateSchema = z.enum(STATES);
const scalar = z.union([z.string(), z.number()]);

const recommendationsSchema: z.ZodType<Recommendation[]> = z
  .array(
    z.object({
      resource: z.object({
        address: z.string(),
        modulePath: z.array(z.string()),
        type: z.enum(['aws_instance', 'aws_db_instance', 'aws_ebs_volume']),
        name: z.string(),
        kind: z.enum(RESOURCE_KINDS),
        id: z.string(),
        region: z.string(),
        attributes: z.record(z.string(), z.unknown()),
      }),
      changes: z.array(z.object({ attribute: z.string(), from: scalar.nullable(), to: scalar })).min(1),
      monthlySavingUsd: z.number(),
      evidence: z.array(
        z.object({
          label: z.string(),
          observed: z.string(),
          projected: z.string().exactOptional(),
          limit: z.string().exactOptional(),
        }),
      ),
      caveats: z.array(z.string()),
      guards: z.array(
        z.object({
          metric: z.enum(METRIC_NAMES),
          breachWhen: z.enum(['above', 'below']),
          threshold: z.number(),
          sustainedPoints: z.number(),
          required: z.boolean(),
        }),
      ),
    }),
  )
  .min(1);

const planSchema: z.ZodType<PlannedEdit> = z.object({
  edits: z.array(
    z.object({
      file: z.string(),
      start: z.int().nonnegative(),
      end: z.int().nonnegative(),
      replacement: z.string(),
    }),
  ),
  trail: z.array(
    z.object({ file: z.string(), line: z.number(), description: z.string(), start: z.literal(true).exactOptional() }),
  ),
  affected: z.array(z.string()),
});

const rowSchema = z.object({
  id: z.string(),
  state: stateSchema,
  created_at: z.number(),
  updated_at: z.number(),
  base_commit: z.string(),
  recommendations: z.string(),
  plan: z.string(),
  pr_number: z.number().nullable(),
  merge_commit: z.string().nullable(),
  deployed_at: z.number().nullable(),
  revert_pr_number: z.number().nullable(),
  reason: z.string().nullable(),
});

const deploymentSchema = z.object({
  resource_key: z.string(),
  resource_id: z.string().nullable(),
  deployed_at: z.number().nullable(),
  running_since: z.number().nullable(),
  missing_since: z.number().nullable(),
  rolled_back: z.number(),
});

const refusalSchema: z.ZodType<Refusal> = z.object({
  address: z.string(),
  code: z.enum(REFUSAL_CODES),
  detail: z.string(),
});

const PATCH_COLUMNS = {
  prNumber: 'pr_number',
  mergeCommit: 'merge_commit',
  deployedAt: 'deployed_at',
  revertPrNumber: 'revert_pr_number',
} as const satisfies Record<keyof ChangePatch, string>;

function encode<T>(schema: z.ZodType<T>, value: T): string {
  // Checked on the way in too: JSON turns NaN into null, which would only surface when the row is next read.
  return JSON.stringify(schema.parse(value));
}

function toChange(raw: unknown): Change {
  const row = rowSchema.parse(raw);
  try {
    return {
      id: row.id,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      baseCommit: row.base_commit,
      recommendations: recommendationsSchema.parse(JSON.parse(row.recommendations)),
      plan: planSchema.parse(JSON.parse(row.plan)),
      prNumber: row.pr_number,
      mergeCommit: row.merge_commit,
      deployedAt: row.deployed_at,
      revertPrNumber: row.revert_pr_number,
      reason: row.reason,
    };
  } catch (cause) {
    throw new Error(`Stored change ${row.id} is unreadable`, { cause });
  }
}

export interface SqliteOptions {
  /** Moves into these states are recorded in the outbox. None by default. */
  notify?: readonly ChangeState[];
  /** `false` still survives a killed process, but not a power cut. It exists to keep tests quick. */
  sync?: boolean;
}

export class SqliteChangeStore implements ChangeStore, OnApplicationShutdown {
  readonly outbox: SqliteOutbox;
  readonly #db: DatabaseSync;

  constructor(path: string, options: SqliteOptions = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.outbox = new SqliteOutbox(this.#db, options.notify);
    try {
      this.#db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON;`);
      this.#useWriteAheadLog();
      if (options.sync === false) this.#db.exec('PRAGMA synchronous = OFF');
      this.#migrate();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /** Nest runs this phase after every job has drained and the HTTP server has stopped answering. */
  onApplicationShutdown(): void {
    this.close();
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }

  insert(change: Change): boolean {
    const recommendations = encode(recommendationsSchema, change.recommendations);
    const plan = encode(planSchema, change.plan);
    return this.#transaction(() => {
      const inserted = this.#run(
        `INSERT INTO changes (id, state, created_at, updated_at, base_commit, recommendations, plan,
           pr_number, merge_commit, deployed_at, revert_pr_number, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        change.id,
        change.state,
        change.createdAt,
        change.updatedAt,
        change.baseCommit,
        recommendations,
        plan,
        change.prNumber,
        change.mergeCommit,
        change.deployedAt,
        change.revertPrNumber,
        change.reason,
      );
      if (inserted) this.#log(change.id, change.createdAt, null, change.state, change.reason ?? '');
      return inserted;
    });
  }

  get(id: string): Change | null {
    const row = this.#db.prepare('SELECT * FROM changes WHERE id = ?').get(id);
    return row ? toChange(row) : null;
  }

  list(filter?: { states?: readonly ChangeState[] }): Change[] {
    const states = JSON.stringify(filter?.states ?? STATES);
    return this.#db
      .prepare('SELECT * FROM changes WHERE state IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid')
      .all(states)
      .map(toChange);
  }

  ids(states: readonly ChangeState[]): string[] {
    return this.#db
      .prepare('SELECT id FROM changes WHERE state IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid')
      .all(JSON.stringify(states))
      .map((row) => String(row['id']));
  }

  page(states: readonly ChangeState[], limit: number, after?: ChangePosition): ChangeIdPage {
    const rows = this.#db
      .prepare(
        `SELECT id, created_at, rowid AS row FROM changes
         WHERE state IN (SELECT value FROM json_each(?)) AND (created_at, rowid) > (?, ?)
         ORDER BY created_at, rowid LIMIT ?`,
      )
      .all(JSON.stringify(states), after?.createdAt ?? -1, after?.row ?? -1, limit + 1);
    const shown = rows.slice(0, limit);
    const last = rows.length > limit ? shown.at(-1) : undefined;
    return {
      ids: shown.map((row) => String(row['id'])),
      next: last ? { createdAt: Number(last['created_at']), row: Number(last['row']) } : null,
    };
  }

  transition(
    id: string,
    from: ChangeState,
    to: ChangeState,
    reason: string,
    at: number,
    patch: ChangePatch = {},
  ): boolean {
    if (!LIFECYCLE[from].includes(to)) throw new Error(`A change cannot go from ${from} to ${to}`);
    // The next state asks for its own pull request, so its branch names start afresh.
    const sets = ['state = ?', 'reason = ?', 'updated_at = ?', 'abandoned_branches = 0'];
    const values: SQLInputValue[] = [to, reason, at];
    for (const [key, column] of Object.entries(PATCH_COLUMNS) as [keyof ChangePatch, string][]) {
      const value = patch[key];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(value);
    }
    return this.#transaction(() => {
      const moved = this.#run(`UPDATE changes SET ${sets.join(', ')} WHERE id = ? AND state = ?`, ...values, id, from);
      if (moved) this.outbox.record(this.#log(id, at, from, to, reason), to, at);
      return moved;
    });
  }

  markAttempt(id: string, state: ChangeState): boolean {
    return this.#transaction(() =>
      this.#run('UPDATE changes SET attempted_in = state WHERE id = ? AND state = ?', id, state),
    );
  }

  attempted(id: string): boolean {
    return this.#db.prepare('SELECT 1 FROM changes WHERE id = ? AND attempted_in = state').get(id) !== undefined;
  }

  abandonedBranches(id: string): number {
    return Number(
      this.#db.prepare('SELECT abandoned_branches FROM changes WHERE id = ?').get(id)?.['abandoned_branches'] ?? 0,
    );
  }

  abandonBranch(id: string, state: ChangeState, abandoned: number): boolean {
    return this.#transaction(() =>
      this.#run(
        `UPDATE changes SET abandoned_branches = abandoned_branches + 1, attempted_in = NULL
         WHERE id = ? AND state = ? AND abandoned_branches = ?`,
        id,
        state,
        abandoned,
      ),
    );
  }

  replan(id: string, next: Replan, reason: string, at: number): boolean {
    const recommendations = encode(recommendationsSchema, next.recommendations);
    const plan = encode(planSchema, next.plan);
    return this.#transaction(() => {
      const updated = this.#run(
        `UPDATE changes SET base_commit = ?, recommendations = ?, plan = ?, reason = ?, updated_at = ?
         WHERE id = ? AND state = 'proposed'`,
        next.baseCommit,
        recommendations,
        plan,
        reason,
        at,
        id,
      );
      if (updated) this.#log(id, at, 'proposed', 'proposed', reason);
      return updated;
    });
  }

  note(id: string, state: ChangeState, reason: string, at: number): boolean {
    return this.#transaction(() => {
      // updated_at is left alone: the workflow uses it to tell how old the evidence is.
      const updated = this.#run(
        'UPDATE changes SET reason = ? WHERE id = ? AND state = ? AND reason IS NOT ?',
        reason,
        id,
        state,
        reason,
      );
      if (updated) this.#log(id, at, state, state, reason);
      return updated;
    });
  }

  withdraw(id: string): boolean {
    return this.#transaction(() =>
      this.#run(`DELETE FROM changes WHERE id = ? AND state = 'proposed' AND attempted_in IS NULL`, id),
    );
  }

  withdrawAttempted(id: string, abandoned: number): boolean {
    return this.#transaction(() =>
      this.#run(`DELETE FROM changes WHERE id = ? AND state = 'proposed' AND abandoned_branches = ?`, id, abandoned),
    );
  }

  deployments(id: string): Deployment[] {
    return this.#db
      .prepare('SELECT * FROM deployments WHERE change_id = ? ORDER BY rowid')
      .all(id)
      .map((raw) => {
        const row = deploymentSchema.parse(raw);
        return {
          key: row.resource_key,
          resourceId: row.resource_id,
          deployedAt: row.deployed_at,
          runningSince: row.running_since,
          missingSince: row.missing_since,
          rolledBack: row.rolled_back === 1,
        };
      });
  }

  saveDeployments(id: string, state: ChangeState, deployments: readonly Deployment[]): void {
    this.#transaction(() => {
      for (const { key, resourceId, deployedAt, runningSince, missingSince, rolledBack } of deployments) {
        this.#run(
          `INSERT INTO deployments
             (change_id, resource_key, resource_id, deployed_at, running_since, missing_since, rolled_back)
           SELECT id, ?, ?, ?, ?, ?, ? FROM changes WHERE id = ? AND state = ?
           ON CONFLICT (change_id, resource_key) DO UPDATE SET resource_id = excluded.resource_id,
             deployed_at = excluded.deployed_at, running_since = excluded.running_since,
             missing_since = excluded.missing_since, rolled_back = excluded.rolled_back`,
          key,
          resourceId,
          deployedAt,
          runningSince,
          missingSince,
          Number(rolledBack),
          id,
          state,
        );
      }
    });
  }

  events(id: string): ChangeEvent[] {
    return this.#db.prepare('SELECT * FROM events WHERE change_id = ? ORDER BY seq').all(id).map(toEvent);
  }

  saveRefusals(refusals: readonly Refusal[], at: number): void {
    this.#transaction(() => {
      this.#db.exec('DELETE FROM refusals');
      const insert = this.#db.prepare('INSERT INTO refusals (address, code, detail, at) VALUES (?, ?, ?, ?)');
      for (const refusal of refusals) insert.run(refusal.address, refusal.code, refusal.detail, at);
    });
  }

  refusals(): Refusal[] {
    return this.#db
      .prepare('SELECT address, code, detail FROM refusals ORDER BY position')
      .all()
      .map((row) => refusalSchema.parse(row));
  }

  acquireLease(owner: string, now: number, ttlMs: number): boolean {
    return this.#transaction(() =>
      this.#run(
        `INSERT INTO lease (id, owner, expires_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
         WHERE lease.owner = excluded.owner OR lease.expires_at <= ?`,
        owner,
        now + ttlMs,
        now,
      ),
    );
  }

  releaseLease(owner: string): void {
    this.#transaction(() => this.#run('DELETE FROM lease WHERE owner = ?', owner));
  }

  /** Unlike other statements, this one can fail at once when another process is just creating the database. */
  #useWriteAheadLog(): void {
    const deadline = performance.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      try {
        this.#db.exec('PRAGMA journal_mode = WAL');
        return;
      } catch (error) {
        const busy = error instanceof Error && 'errcode' in error && error.errcode === SQLITE_BUSY;
        if (!busy || performance.now() > deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }

  #migrate(): void {
    this.#transaction(() => {
      const version = Number(this.#db.prepare('PRAGMA user_version').get()?.['user_version']);
      if (version > MIGRATIONS.length) {
        throw new Error(`Database schema ${version} is newer than this version of Terratrim supports`);
      }
      for (const sql of MIGRATIONS.slice(version)) this.#db.exec(sql);
      this.#db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  }

  #run(sql: string, ...values: SQLInputValue[]): boolean {
    return Number(this.#db.prepare(sql).run(...values).changes) > 0;
  }

  /** The number of the new event. */
  #log(id: string, at: number, from: ChangeState | null, to: ChangeState, reason: string): number {
    const { lastInsertRowid } = this.#db
      .prepare('INSERT INTO events (change_id, at, from_state, to_state, reason) VALUES (?, ?, ?, ?, ?)')
      .run(id, at, from, to, reason);
    return Number(lastInsertRowid);
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}
