/** Shared domain vocabulary. Pure types: nothing here may import NestJS, AWS or GitHub code. */

export type ResourceKind = 'ec2' | 'rds' | 'ebs';

/** One live resource as recorded in Terraform state. */
export interface ManagedResource {
  /** Full address, e.g. `module.api["eu"].aws_instance.web[0]`. */
  address: string;
  /** Module names without instance keys, e.g. `['api']`. Root is `[]`. */
  modulePath: string[];
  type: 'aws_instance' | 'aws_db_instance' | 'aws_ebs_volume';
  name: string;
  kind: ResourceKind;
  /** Provider id: instance id, DB identifier, or volume id. */
  id: string;
  region: string;
  attributes: Readonly<Record<string, unknown>>;
}

/** An attribute the rules want changed. `from: null` means the attribute may be absent and must be inserted. */
export interface AttributeChange {
  attribute: string;
  from: string | number | null;
  to: string | number;
}

export interface Evidence {
  label: string;
  /** Human-readable, already formatted with units. */
  observed: string;
  /** What we expect after the change, when that is meaningful. */
  projected?: string;
  limit?: string;
}

export interface Recommendation {
  resource: ManagedResource;
  changes: AttributeChange[];
  /** On-demand list price estimate, USD per month. Always positive. */
  monthlySavingUsd: number;
  evidence: Evidence[];
  caveats: string[];
  /** Expectations the watch phase tests against. */
  guards: Guard[];
}

/** A machine-checkable expectation about a metric after deployment. */
export interface Guard {
  metric: MetricName;
  /** Which direction is bad. */
  breachWhen: 'above' | 'below';
  threshold: number;
  /** Consecutive datapoints in breach before we call it a regression. */
  sustainedPoints: number;
  /** If true, the change cannot be verified without data for this metric. */
  required: boolean;
}

/** Why a resource is not being changed. Refusing is a normal, reported result, not an error. */
export interface Refusal {
  address: string;
  code: RefusalCode;
  detail: string;
}

export type RefusalCode =
  | 'already-right-sized'
  | 'insufficient-data'
  | 'missing-memory-metric'
  | 'burstable'
  | 'autoscaled'
  | 'local-storage'
  | 'unsupported-engine'
  | 'unknown-type'
  | 'no-saving'
  | 'untraceable-expression'
  | 'remote-module'
  | 'ignored-by-lifecycle'
  | 'drift'
  | 'shared-source'
  | 'parse-error';

export type RuleResult = { ok: true; recommendation: Recommendation } | { ok: false; refusal: Refusal };

// ---------------------------------------------------------------- metrics

export type MetricName =
  | 'cpu_percent'
  | 'memory_used_percent'
  | 'freeable_memory_bytes'
  | 'db_connections'
  | 'read_latency_seconds'
  | 'write_latency_seconds'
  | 'network_bytes_per_second'
  | 'status_check_failed'
  | 'volume_iops'
  | 'volume_throughput_mibps';

export interface DataPoint {
  /** Epoch milliseconds, start of the period. */
  t: number;
  /**
   * Worst value in the period (maximum, or minimum for freeable memory). EC2 network and EBS rates are the exception:
   * CloudWatch only has sums for them, so they are averages over the period and hide shorter bursts.
   */
  v: number;
}

export interface Series {
  metric: MetricName;
  periodSeconds: number;
  /** Ascending by `t`, no duplicates. Gaps are simply absent points; never zero-filled. */
  points: DataPoint[];
}

export interface TimeRange {
  from: number;
  to: number;
}

// ---------------------------------------------------------------- source edits

/** Repo-relative POSIX path -> file content. */
export type FileSet = ReadonlyMap<string, string>;

/** Replaces `[start, end)` (UTF-16 string offsets) in `file`. `start === end` inserts. */
export interface SourceEdit {
  file: string;
  start: number;
  end: number;
  replacement: string;
}

export interface TraceHop {
  file: string;
  line: number;
  /** e.g. `module.api → var.instance_type`. */
  description: string;
}

export interface PlannedEdit {
  edits: SourceEdit[];
  /** From the resource attribute to the literal that sets it. */
  trail: TraceHop[];
  /** Every managed resource address whose value changes with these edits, sorted. */
  affected: string[];
}

export type TraceResult = { ok: true; plan: PlannedEdit } | { ok: false; refusal: Refusal };

// ---------------------------------------------------------------- change lifecycle

/**
 * proposed → pr_open → merged → watching → verified
 *                   ↘ closed            ↘ regressed → revert_open → reverted
 *                                                                 ↘ revert_closed
 * regressed → reverted (the source already has the old value) | superseded (someone resized it by hand)
 * merged | watching → superseded (someone changed the live value to something else)
 * merged → stalled (never deployed), watching → inconclusive (not enough data by the deadline)
 */
export type ChangeState =
  | 'proposed'
  | 'pr_open'
  | 'closed'
  | 'merged'
  | 'stalled'
  | 'watching'
  | 'verified'
  | 'inconclusive'
  | 'superseded'
  | 'regressed'
  | 'revert_open'
  | 'reverted'
  | 'revert_closed';

export const TERMINAL_STATES: readonly ChangeState[] = [
  'closed',
  'stalled',
  'verified',
  'inconclusive',
  'superseded',
  'reverted',
  'revert_closed',
];

export interface Change {
  /** Deterministic: hash of repo + sorted affected addresses + target changes + baseCommit. */
  id: string;
  state: ChangeState;
  createdAt: number;
  updatedAt: number;
  baseCommit: string;
  /** One per affected resource; they ship and are judged together. */
  recommendations: Recommendation[];
  plan: PlannedEdit;
  prNumber: number | null;
  mergeCommit: string | null;
  /** When every affected resource was first seen live at its target. */
  deployedAt: number | null;
  revertPrNumber: number | null;
  /** Why we entered the current state, for humans. */
  reason: string | null;
}

export interface ChangeEvent {
  changeId: string;
  at: number;
  from: ChangeState | null;
  to: ChangeState;
  reason: string;
}
