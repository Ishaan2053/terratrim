import type { ChangeState } from './lifecycle.js';

/** Shared domain vocabulary. Pure types: nothing here may import NestJS, AWS or GitHub code. */

export const RESOURCE_KINDS = ['ec2', 'rds', 'ebs'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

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

export const REFUSAL_CODES = [
  'already-right-sized',
  'insufficient-data',
  /** Something broke while looking at the resource, which says nothing about the resource itself. */
  'evaluation-failed',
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
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

export type RuleResult = { ok: true; recommendation: Recommendation } | { ok: false; refusal: Refusal };

// ---------------------------------------------------------------- metrics

export const METRIC_NAMES = [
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
  /** The busiest minute of the period. Only volumes on Nitro instances have these. */
  'volume_peak_iops',
  'volume_peak_throughput_mibps',
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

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
export interface FileSet extends ReadonlyMap<string, string> {
  /** Files and links that exist but were not read, by path. What depends on one has to be refused. */
  readonly unread?: ReadonlyMap<string, UnreadFile>;
  /** Where the files come from, if known. A module source can name the same repository by its URL. */
  readonly repository?: { name: string; baseBranch: string };
}

export interface UnreadFile {
  /** Completes the sentence "`path` is ...". */
  reason: string;
  /** Only for a symbolic link: the path it leads to, or null if that is not in the repository. */
  target?: string | null;
  /** What could be decoded, if anything. Too damaged to parse or edit, but good enough to look for names in. */
  text?: string;
}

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
  /** Another attribute or resource starts here, whose value is followed from the beginning. */
  start?: true;
}

export interface PlannedEdit {
  edits: SourceEdit[];
  /** From the resource attribute to the literal that sets it. */
  trail: TraceHop[];
  /** Every managed resource address whose value changes with these edits, sorted. */
  affected: string[];
}

// ---------------------------------------------------------------- changes

export interface Change {
  /** Deterministic: hash of root directory, base commit and wanted values per address. Not of the repository. */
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
  /** When the last of the resources that reached their target was first seen there. Others may be missing: see `reason`. */
  deployedAt: number | null;
  revertPrNumber: number | null;
  /** Why we entered the current state, for humans. */
  reason: string | null;
}

/** What has been seen of one resource since its change was merged. */
export interface Deployment {
  /**
   * Which recommendation of the change it belongs to: `keyOf` its resource. The address alone is not enough, because
   * every workspace has the same ones.
   */
  key: string;
  /** The instance last seen at the target. An apply can replace it under the same address. */
  resourceId: string | null;
  /** When the resource was first seen at the target. Null if it never was. */
  deployedAt: number | null;
  /** Since when this instance has been at the target without a break. Null while it is not. */
  runningSince: number | null;
  /** Since when AWS has not known the resource. Null while it does. */
  missingSince: number | null;
  /** Whether someone gave it the original size back, and nobody has applied the new one since. */
  rolledBack: boolean;
}

export interface ChangeEvent {
  changeId: string;
  at: number;
  from: ChangeState | null;
  to: ChangeState;
  reason: string;
}
