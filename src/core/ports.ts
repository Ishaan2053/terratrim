import type {
  Change,
  ChangeEvent,
  ChangeState,
  FileSet,
  ManagedResource,
  MetricName,
  Refusal,
  Series,
  SourceEdit,
  TimeRange,
} from './types.js';

/** Injection tokens. Always inject with an explicit `@Inject(TOKEN)`; we never rely on emitted type metadata. */
export const CLOUD = Symbol('Cloud');
export const FORGE = Symbol('Forge');
export const STATE_SOURCE = Symbol('StateSource');
export const CHANGE_STORE = Symbol('ChangeStore');
export const CATALOG = Symbol('Catalog');
export const CLOCK = Symbol('Clock');
export const CONFIG = Symbol('Config');

export interface Clock {
  now(): number;
}

/** Read-only view of AWS. No implementation may expose a mutating call. */
export interface Cloud {
  /** Missing metrics are omitted from the result, never returned as zeros. */
  metrics(
    resource: ManagedResource,
    names: readonly MetricName[],
    range: TimeRange,
    periodSeconds: number,
  ): Promise<Series[]>;
  /** Live values keyed by Terraform attribute name (`instance_type`, `instance_class`, `type`, `iops`, `throughput`). Null if the resource no longer exists. */
  liveAttributes(resource: ManagedResource): Promise<Record<string, string | number> | null>;
  /** Tags as seen live, used for autoscaling detection and opt-out. */
  tags(resource: ManagedResource): Promise<Record<string, string>>;
}

export interface PullRequest {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  /** Can be null even when merged, if the forge does not report it. */
  mergeCommit: string | null;
}

export interface OpenPullRequest {
  /** Deterministic per change, so a retry after a crash finds the earlier attempt. */
  branch: string;
  baseCommit: string;
  title: string;
  body: string;
  commitMessage: string;
  /** Full new content of each changed file. */
  files: FileSet;
}

export interface Forge {
  /** Head commit of the configured base branch. */
  headCommit(): Promise<string>;
  /**
   * Every Terraform file in the repository (see `isTerraformPath`), not only those under the configured root. The tracer
   * needs the others to notice that a module is shared with another root, or that an unread file overrides a value.
   */
  readFiles(commit: string): Promise<FileSet>;
  /**
   * Idempotent on `branch`: if a PR (in any state) already exists for it, return that one.
   * If only the branch exists (crash between steps), reuse it.
   */
  ensurePullRequest(request: OpenPullRequest): Promise<PullRequest>;
  getPullRequest(number: number): Promise<PullRequest>;
}

export interface StateSource {
  /** Raw Terraform state JSON documents (format version 4). */
  load(): Promise<unknown[]>;
}

export interface ChangeStore {
  /** Inserts and records the first event. Returns false, changing nothing, if the id already exists. */
  insert(change: Change): boolean;
  get(id: string): Change | null;
  list(filter?: { states?: readonly ChangeState[] }): Change[];
  /**
   * Atomically moves `id` from `from` to `to`, applies `patch` and appends an event.
   * Returns false if the change is no longer in `from` (someone else got there first).
   * Throws on a transition the lifecycle does not allow.
   */
  transition(id: string, from: ChangeState, to: ChangeState, reason: string, at: number, patch?: ChangePatch): boolean;
  events(id: string): ChangeEvent[];
  /** Replaces the refusals of the previous scan. */
  saveRefusals(refusals: readonly Refusal[], at: number): void;
  refusals(): Refusal[];
  /** Exclusive, expiring lease so two processes never tick at once. */
  acquireLease(owner: string, now: number, ttlMs: number): boolean;
  releaseLease(owner: string): void;
}

export type ChangePatch = Partial<Pick<Change, 'prNumber' | 'mergeCommit' | 'deployedAt' | 'revertPrNumber'>>;

export interface InstanceSpec {
  type: string;
  family: string;
  vcpu: number;
  memoryGiB: number;
  /** Advertised network, Gbps. `burst` means "Up to". Null if AWS does not publish a number. */
  networkGbps: { value: number; burst: boolean } | null;
  localStorage: boolean;
  burstable: boolean;
}

export interface Catalog {
  publishedAt: string;
  ec2(type: string): InstanceSpec | null;
  rds(instanceClass: string): InstanceSpec | null;
  /** Next size down in the same family, or null at the bottom or if unknown. Never returns metal. */
  nextSmaller(kind: 'ec2' | 'rds', type: string): string | null;
  /** On-demand USD/hour. EC2 is shared-tenancy Linux. Null if we have no price: callers must refuse, not guess. */
  ec2Hourly(region: string, type: string): number | null;
  rdsHourly(region: string, instanceClass: string, engine: string, multiAz: boolean): number | null;
  ebs(region: string): EbsPrices | null;
}

export interface EbsPrices {
  gp2GiBMonth: number;
  gp3GiBMonth: number;
  /** Per provisioned IOPS-month above 3000. */
  gp3IopsMonth: number;
  /** Per provisioned MiB/s-month above 125. */
  gp3ThroughputMonth: number;
}

export type { SourceEdit };
