import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import type { ChangePatch, ChangeStore } from '../core/ports.js';
import type { Change, ChangeEvent, ChangeState, PlannedEdit, Recommendation, Refusal } from '../core/types.js';

/** Every move a change may make. A state with no exits is terminal. */
export const LIFECYCLE: Readonly<Record<ChangeState, readonly ChangeState[]>> = {
  proposed: ['pr_open'],
  pr_open: ['merged', 'closed'],
  merged: ['watching', 'stalled', 'superseded'],
  watching: ['verified', 'regressed', 'inconclusive', 'superseded'],
  regressed: ['revert_open', 'reverted', 'superseded'],
  revert_open: ['reverted', 'revert_closed'],
  closed: [],
  stalled: [],
  verified: [],
  inconclusive: [],
  superseded: [],
  reverted: [],
  revert_closed: [],
};

export type Replan = Pick<Change, 'baseCommit' | 'recommendations' | 'plan'>;

/** What the engine needs beyond the shared port: bookkeeping that is not a lifecycle move. */
export interface EngineStore extends ChangeStore {
  /** Ids in the given states, oldest first. Unlike `list`, one unreadable row does not hide the others. */
  ids(states: readonly ChangeState[]): string[];
  /** Records that we are about to ask the forge for a pull request, so a restart knows one may already exist. */
  markAttempt(id: string, state: ChangeState): boolean;
  /** Whether the pull request for the current state may already exist. */
  attempted(id: string): boolean;
  /** Swaps the plan of a change that is still `proposed`. The id, and so the branch, stays the same. */
  replan(id: string, next: Replan, reason: string, at: number): boolean;
  /** Updates the reason without moving. Returns false if nothing changed, so callers can announce it once. */
  note(id: string, state: ChangeState, reason: string, at: number): boolean;
  /** Forgets a `proposed` change that never reached the forge. */
  withdraw(id: string): boolean;
}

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
];

const stateSchema = z.enum(Object.keys(LIFECYCLE) as [ChangeState, ...ChangeState[]]);
const scalar = z.union([z.string(), z.number()]);

const recommendationsSchema: z.ZodType<Recommendation[]> = z
  .array(
    z.object({
      resource: z.object({
        address: z.string(),
        modulePath: z.array(z.string()),
        type: z.enum(['aws_instance', 'aws_db_instance', 'aws_ebs_volume']),
        name: z.string(),
        kind: z.enum(['ec2', 'rds', 'ebs']),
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
          metric: z.enum([
            'cpu_percent',
            'memory_used_percent',
            'freeable_memory_bytes',
            'db_connections',
            'read_latency_seconds',
            'write_latency_seconds',
            'network_bytes_per_second',
            'status_check_failed',
            'volume_iops',
            'volume_throughput_mibps',
          ]),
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
  trail: z.array(z.object({ file: z.string(), line: z.number(), description: z.string() })),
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

const eventSchema = z.object({
  change_id: z.string(),
  at: z.number(),
  from_state: stateSchema.nullable(),
  to_state: stateSchema,
  reason: z.string(),
});

const refusalSchema: z.ZodType<Refusal> = z.object({
  address: z.string(),
  code: z.enum([
    'already-right-sized',
    'insufficient-data',
    'missing-memory-metric',
    'burstable',
    'autoscaled',
    'local-storage',
    'unsupported-engine',
    'unknown-type',
    'no-saving',
    'untraceable-expression',
    'remote-module',
    'ignored-by-lifecycle',
    'drift',
    'shared-source',
    'parse-error',
  ]),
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

export class SqliteChangeStore implements EngineStore {
  readonly #db: DatabaseSync;

  /** `sync: false` still survives a killed process, but not a power cut. It exists to keep tests quick. */
  constructor(path: string, options: { sync?: boolean } = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      if (options.sync === false) this.#db.exec('PRAGMA synchronous = OFF');
      this.#migrate();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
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
    const states = JSON.stringify(filter?.states ?? Object.keys(LIFECYCLE));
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

  transition(
    id: string,
    from: ChangeState,
    to: ChangeState,
    reason: string,
    at: number,
    patch: ChangePatch = {},
  ): boolean {
    if (!LIFECYCLE[from].includes(to)) throw new Error(`A change cannot go from ${from} to ${to}`);
    const sets = ['state = ?', 'reason = ?', 'updated_at = ?'];
    const values: SQLInputValue[] = [to, reason, at];
    for (const [key, column] of Object.entries(PATCH_COLUMNS) as [keyof ChangePatch, string][]) {
      const value = patch[key];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(value);
    }
    return this.#transaction(() => {
      const moved = this.#run(`UPDATE changes SET ${sets.join(', ')} WHERE id = ? AND state = ?`, ...values, id, from);
      if (moved) this.#log(id, at, from, to, reason);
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
      // updated_at is left alone: the engine uses it to tell how old the evidence is.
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

  events(id: string): ChangeEvent[] {
    return this.#db
      .prepare('SELECT * FROM events WHERE change_id = ? ORDER BY seq')
      .all(id)
      .map((raw) => {
        const row = eventSchema.parse(raw);
        return { changeId: row.change_id, at: row.at, from: row.from_state, to: row.to_state, reason: row.reason };
      });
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

  #log(id: string, at: number, from: ChangeState | null, to: ChangeState, reason: string): void {
    this.#run(
      'INSERT INTO events (change_id, at, from_state, to_state, reason) VALUES (?, ?, ?, ?, ?)',
      id,
      at,
      from,
      to,
      reason,
    );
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
