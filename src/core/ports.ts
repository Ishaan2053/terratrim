import type { ChangeState } from './lifecycle.js';
import type {
  Change,
  ChangeEvent,
  Deployment,
  FileSet,
  ManagedResource,
  MetricName,
  Refusal,
  Series,
  TimeRange,
} from './types.js';

/** Injection tokens. Always inject with an explicit `@Inject(TOKEN)`; we never rely on emitted type metadata. */
export const CLOUD = Symbol('Cloud');
export const FORGE = Symbol('Forge');
export const STATE_SOURCE = Symbol('StateSource');
export const CHANGE_STORE = Symbol('ChangeStore');
export const NOTIFICATION_OUTBOX = Symbol('NotificationOutbox');
export const CATALOG = Symbol('Catalog');
export const CLOCK = Symbol('Clock');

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
  /** What AWS can tell about when the resource last changed size, as far back as `range` goes. */
  sizeHistory(resource: ManagedResource, range: TimeRange, periodSeconds: number): Promise<SizeHistory>;
}

export interface SizeHistory {
  /** Metrics from before this moment were measured on another size. Null if no change was seen. */
  changedAt: number | null;
  /** From here on a change would have been seen. Before it, nobody can say which size the metrics belong to. */
  knownFrom: number;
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

/**
 * The branch has no pull request, in any state, and none can be opened from it: it holds something else, or nothing that
 * is not in the base branch already. Only a different branch name can help.
 */
export class BranchUnusableError extends Error {
  override readonly name = 'BranchUnusableError';
}

export interface Forge {
  /** Head commit of the configured base branch. */
  headCommit(): Promise<string>;
  /**
   * Every Terraform file in the repository (see `isTerraformPath`), not only those under the configured root. The tracer
   * needs the others to notice that a module is shared with another root, or that an unread file overrides a value.
   * Symbolic links, whatever they lead to, and files that are too large or not text are listed as `unread`.
   */
  readFiles(commit: string): Promise<FileSet>;
  /**
   * Idempotent on `branch`: if a PR (in any state) already exists for it, return that one.
   * If only the branch exists (crash between steps), reuse it if it holds exactly this request. Otherwise reject with
   * `BranchUnusableError` and leave the branch as it is.
   */
  ensurePullRequest(request: OpenPullRequest): Promise<PullRequest>;
  getPullRequest(number: number): Promise<PullRequest>;
  /**
   * The pull request of a branch, in any state. Null only if there certainly is none: the implementation must allow for
   * listings that lag behind.
   */
  findPullRequest(branch: string): Promise<PullRequest | null>;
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

  // Bookkeeping that is not a lifecycle move.

  /** Ids in the given states, oldest first. Unlike `list`, one unreadable row does not hide the others. */
  ids(states: readonly ChangeState[]): string[];
  /** Part of `ids`, starting behind `after`. The position stays valid if the change it came from moves or disappears. */
  page(states: readonly ChangeState[], limit: number, after?: ChangePosition): ChangeIdPage;
  /** Records that we are about to ask the forge for a pull request, so a restart knows one may already exist. */
  markAttempt(id: string, state: ChangeState): boolean;
  /** Whether the pull request for the current state may already exist. */
  attempted(id: string): boolean;
  /** How many branches were given up for the pull request of the current state. The branch name depends on it. */
  abandonedBranches(id: string): number;
  /**
   * Gives up the current branch, which must be known to have no pull request, and so forgets the attempt. `abandoned` is
   * the count it was based on: returns false, changing nothing, if that or the state has moved on.
   */
  abandonBranch(id: string, state: ChangeState, abandoned: number): boolean;
  /** Swaps the plan of a change that is still `proposed`. The id, and so the branch, stays the same. */
  replan(id: string, next: Replan, reason: string, at: number): boolean;
  /** Updates the reason without moving. Returns false if nothing changed, so callers can announce it once. */
  note(id: string, state: ChangeState, reason: string, at: number): boolean;
  /** Forgets a `proposed` change that never reached the forge. */
  withdraw(id: string): boolean;
  /**
   * Forgets a `proposed` change although a pull request was attempted. The current branch must be known to have none.
   * `abandoned` is the count that was based on: returns false, changing nothing, if it or the state has moved on.
   */
  withdrawAttempted(id: string, abandoned: number): boolean;
  /** What is known about the resources of a change. Empty until it has been merged. */
  deployments(id: string): Deployment[];
  /** Inserts or replaces by key. Does nothing if the change is no longer in `state`. */
  saveDeployments(id: string, state: ChangeState, deployments: readonly Deployment[]): void;
}

/**
 * Moves that still have to be announced to a webhook. The store records them together with the move itself, so that a crash
 * can lose neither. Not part of `ChangeStore`, because the workflow must not know about it.
 */
export interface NotificationOutbox {
  /**
   * Takes the notification that has been due the longest and counts an attempt. Nobody gets it again before `until`, by
   * which time the attempt must be over. Null if none is due.
   */
  claim(now: number, until: number): ClaimedNotification | null;
  /** Forgets the notification. */
  delivered(id: string): void;
  postpone(id: string, until: number): void;
  /** Not offered again, but still counted. */
  giveUp(id: string, at: number): void;
  counts(): { pending: number; givenUp: number };
}

export interface ClaimedNotification {
  /** The same for every attempt, so that receivers can recognise a repetition. */
  id: string;
  /** 1 for the first. */
  attempt: number;
  event: ChangeEvent;
}

/** A place in the order of `ids`. */
export interface ChangePosition {
  createdAt: number;
  row: number;
}

export interface ChangeIdPage {
  ids: string[];
  /** Null if nothing follows. */
  next: ChangePosition | null;
}

export type Replan = Pick<Change, 'baseCommit' | 'recommendations' | 'plan'>;

export type ChangePatch = Partial<Pick<Change, 'prNumber' | 'mergeCommit' | 'deployedAt' | 'revertPrNumber'>>;

export interface InstanceSpec {
  type: string;
  family: string;
  vcpu: number;
  memoryGiB: number;
  /** Advertised network, Gbps. `burst` means "Up to". Null if AWS does not publish a number. */
  networkGbps: { value: number; burst: boolean } | null;
  /** What remains of "Up to" once burst credits are spent. Null if we do not know it. */
  networkBaselineGbps: number | null;
  localStorage: boolean;
  /** Full CPU speed is not guaranteed all the time: `t` and `-flex` families. */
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
