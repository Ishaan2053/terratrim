import { createHash, randomUUID } from 'node:crypto';
import { evaluate, METRICS } from '../analysis/evaluate.js';
import { judge } from '../analysis/judge.js';
import type { Catalog, ChangePatch, Clock, Cloud, Forge, PullRequest, StateSource } from '../core/ports.js';
import {
  type Change,
  type ChangeEvent,
  type ChangeState,
  type FileSet,
  type ManagedResource,
  type Recommendation,
  type Refusal,
  type RuleResult,
  type SourceEdit,
  TERMINAL_STATES,
} from '../core/types.js';
import { applyEdits, planRevert } from '../terraform/edit.js';
import { parseState } from '../terraform/state.js';
import { planEdits } from '../terraform/trace.js';
import { renderChangePr, renderRevertPr } from './pr-text.js';
import { type EngineStore, LIFECYCLE } from './store.js';

export interface EngineConfig {
  rootDir: string;
  varFiles: string[];
  fallbackRegion: string;
  lookbackDays: number;
  periodSeconds: number;
  soakMs: number;
  watchDeadlineMs: number;
  deployDeadlineMs: number;
  maxOpenPrs: number;
  dryRun: boolean;
  minMonthlySavingUsd: number;
}

/** Something worth logging. `transition` mirrors the stored event; the others are not lifecycle moves. */
export type EngineEvent =
  | ({ kind: 'transition' } & ChangeEvent)
  | { kind: 'notice' | 'error'; at: number; changeId: string | null; address: string | null; message: string };

/** The pure steps, replaceable in tests. */
export interface EngineSteps {
  parseState: typeof parseState;
  planEdits: typeof planEdits;
  applyEdits: typeof applyEdits;
  planRevert: typeof planRevert;
  evaluate: typeof evaluate;
  judge: typeof judge;
  metrics: typeof METRICS;
}

export interface EngineOptions {
  cloud: Cloud;
  forge: Forge;
  stateSource: StateSource;
  store: EngineStore;
  catalog: Catalog;
  clock: Clock;
  config: EngineConfig;
  onEvent?: (event: EngineEvent) => void;
  steps?: Partial<EngineSteps>;
}

/** Longer than the slowest single call: the GitHub client may wait out three rate limits of two minutes each. */
export const LEASE_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
/** A proposal older than this is measured again before we ask anyone to review it. */
const MAX_PROPOSAL_AGE_MS = DAY_MS;
const PARALLEL_READS = 8;
const ACTIVE_STATES = (Object.keys(LIFECYCLE) as ChangeState[]).filter((state) => !TERMINAL_STATES.includes(state));
/** People said no, or the size proved too small. Asking again would be noise. */
const REJECTED_STATES: readonly ChangeState[] = ['closed', 'reverted', 'revert_closed'];
const SECRET_ATTRIBUTE = /password|secret|token|private_key|user_data/i;

class LeaseLost extends Error {}

type Placement = 'target' | 'pending' | 'elsewhere' | 'gone';

/** What one scan or tick has already read. Commits are immutable, so their files are read once. */
class Reads {
  readonly #files = new Map<string, Promise<FileSet>>();
  #resources: Promise<ManagedResource[]> | null = null;

  constructor(
    private readonly forge: Forge,
    private readonly loadResources: () => Promise<ManagedResource[]>,
  ) {}

  files(commit: string): Promise<FileSet> {
    const known = this.#files.get(commit);
    if (known) return known;
    const reading = this.forge.readFiles(commit);
    this.#files.set(commit, reading);
    // A failed read must not be remembered, or one hiccup would fail every other change in this run.
    reading.catch(() => this.#files.delete(commit));
    return reading;
  }

  resources(): Promise<ManagedResource[]> {
    if (this.#resources) return this.#resources;
    const reading = this.loadResources();
    this.#resources = reading;
    reading.catch(() => {
      this.#resources = null;
    });
    return reading;
  }
}

export class ChangeEngine {
  readonly #options: EngineOptions;
  readonly #steps: EngineSteps;
  readonly #owner = randomUUID();
  #queue: Promise<void> = Promise.resolve();

  constructor(options: EngineOptions) {
    this.#options = options;
    this.#steps = {
      parseState,
      planEdits,
      applyEdits,
      planRevert,
      evaluate,
      judge,
      metrics: METRICS,
      ...options.steps,
    };
  }

  /** Looks for savings and records them as proposed changes. Rejects if state or source cannot be read at all. */
  scan(): Promise<void> {
    return this.#exclusively(() => this.#scan());
  }

  /** Moves every unfinished change forward by at most one state. */
  advance(): Promise<void> {
    return this.#exclusively(() => this.#advance());
  }

  // -------------------------------------------------------------- scan

  async #scan(): Promise<void> {
    const { store, forge, config, clock } = this.#options;
    const reads = this.#reads();
    const resources = await reads.resources();
    const baseCommit = await forge.headCommit();
    const files = await reads.files(baseCommit);

    const refusals: Refusal[] = [];
    const recommendations: Recommendation[] = [];
    const busy = this.#busyAddresses();
    const idle = resources.filter((resource) => !busy.has(resource.address));
    for (let start = 0; start < idle.length; start += PARALLEL_READS) {
      this.#renewLease();
      const batch = idle.slice(start, start + PARALLEL_READS);
      const results = await Promise.all(batch.map((resource) => this.#evaluateSafely(resource)));
      for (const result of results) {
        if (result.ok) recommendations.push(result.recommendation);
        else refusals.push(result.refusal);
      }
    }

    // Every resource is passed, not only the idle ones, so the planner can see who else shares a value.
    const planned = this.#steps.planEdits({
      files,
      rootDir: config.rootDir,
      varFiles: config.varFiles,
      resources,
      recommendations,
    });
    refusals.push(...planned.refusals);

    const candidates: Change[] = [];
    // One moment for the whole scan: changes are listed by age, and within a scan the largest saving must come first.
    const now = clock.now();
    for (const { recommendations: group, plan } of planned.plans) {
      const total = saving(group);
      if (total < config.minMonthlySavingUsd) {
        const detail = `Saves about $${total.toFixed(2)} a month, below the configured minimum of $${config.minMonthlySavingUsd}`;
        refusals.push(
          ...group.map(({ resource }) => ({ address: resource.address, code: 'no-saving' as const, detail })),
        );
        continue;
      }
      candidates.push({
        id: changeId(config.rootDir, baseCommit, group),
        state: 'proposed',
        createdAt: now,
        updatedAt: now,
        baseCommit,
        recommendations: group.map(withoutSecrets),
        plan,
        prNumber: null,
        mergeCommit: null,
        deployedAt: null,
        revertPrNumber: null,
        reason: `Saves about $${total.toFixed(2)} a month`,
      });
    }
    candidates.sort((a, b) => saving(b.recommendations) - saving(a.recommendations) || (a.id < b.id ? -1 : 1));

    this.#renewLease();
    store.saveRefusals(refusals, clock.now());

    // Read again: a long scan may have outlived the list it started from.
    const taken = this.#busyAddresses();
    const rejected = new Set(
      store.list({ states: REJECTED_STATES }).flatMap((change) => targets(change.recommendations)),
    );
    // A dry run opens nothing, so there is no reason to hide findings behind the limit.
    let slots = config.dryRun ? Infinity : config.maxOpenPrs - store.ids(['proposed', 'pr_open']).length;
    let postponed = 0;
    let declined = 0;
    for (const change of candidates) {
      if (change.plan.affected.some((address) => taken.has(address))) continue;
      if (targets(change.recommendations).some((target) => rejected.has(target))) {
        declined++;
        continue;
      }
      if (slots <= 0) {
        postponed++;
        continue;
      }
      if (!store.insert(change)) continue;
      slots--;
      this.#emit({
        kind: 'transition',
        changeId: change.id,
        at: change.createdAt,
        from: null,
        to: 'proposed',
        reason: change.reason ?? '',
      });
    }
    if (postponed > 0) {
      this.#report(
        'notice',
        `Findings waiting until fewer than ${config.maxOpenPrs} pull requests are open: ${postponed}`,
      );
    }
    if (declined > 0)
      this.#report('notice', `Findings left out because they were closed or reverted before: ${declined}`);
  }

  async #evaluateSafely(resource: ManagedResource): Promise<RuleResult> {
    try {
      return await this.#evaluate(resource);
    } catch (error) {
      const detail = `Could not be evaluated: ${message(error)}`;
      this.#report('error', detail, { address: resource.address });
      return { ok: false, refusal: { address: resource.address, code: 'insufficient-data', detail } };
    }
  }

  async #evaluate(resource: ManagedResource): Promise<RuleResult> {
    const { cloud, catalog, clock, config } = this.#options;
    const to = clock.now();
    const range = { from: to - config.lookbackDays * DAY_MS, to };
    const [tags, series] = await Promise.all([
      cloud.tags(resource),
      cloud.metrics(resource, this.#steps.metrics[resource.kind], range, config.periodSeconds),
    ]);
    return this.#steps.evaluate({ resource, tags, series, range, catalog });
  }

  #busyAddresses(): Set<string> {
    const active = this.#options.store.list({ states: ACTIVE_STATES });
    return new Set(
      active.flatMap((change) => [
        ...change.plan.affected,
        ...change.recommendations.map(({ resource }) => resource.address),
      ]),
    );
  }

  // -------------------------------------------------------------- advance

  async #advance(): Promise<void> {
    const { store } = this.#options;
    const reads = this.#reads();
    for (const id of store.ids(ACTIVE_STATES)) {
      this.#renewLease();
      try {
        const change = store.get(id);
        if (change) await this.#step(change, reads);
      } catch (error) {
        if (error instanceof LeaseLost) throw error;
        this.#report('error', message(error), { changeId: id });
      }
    }
  }

  async #step(change: Change, reads: Reads): Promise<void> {
    switch (change.state) {
      case 'proposed':
        return this.#openPullRequest(change, reads);
      case 'pr_open':
        return this.#pollPullRequest(change);
      case 'merged':
        return this.#awaitDeployment(change, reads);
      case 'watching':
        return this.#watch(change, reads);
      case 'regressed':
        return this.#openRevert(change, reads);
      case 'revert_open':
        return this.#pollRevert(change);
      default:
        return;
    }
  }

  async #openPullRequest(proposed: Change, reads: Reads): Promise<void> {
    const { store, forge, clock, config } = this.#options;
    const stale = clock.now() - proposed.updatedAt > MAX_PROPOSAL_AGE_MS;
    if (config.dryRun) {
      // Nothing is opened, but findings are still shown to people, so they must not go stale.
      if (stale) {
        const head = await forge.headCommit();
        await this.#replan(proposed, head, await reads.files(head), reads);
      }
      return;
    }
    const attempted = store.attempted(proposed.id);
    // An earlier attempt may already have opened its pull request, so finishing it does not add one.
    if (!attempted && store.ids(['pr_open']).length >= config.maxOpenPrs) return;

    let change = proposed;
    const head = await forge.headCommit();
    const headFiles = await reads.files(head);
    let baseFiles = await reads.files(change.baseCommit);
    let adopting = false;

    const moved = !sameFiles(baseFiles, headFiles);
    if (moved && attempted && this.#steps.planRevert(baseFiles, change.plan.edits, headFiles) !== null) {
      // Our edit is already in the base branch: the pull request was opened and merged before we could record it.
      adopting = true;
    } else if (moved || stale) {
      const fresh = await this.#replan(change, head, headFiles, reads);
      if (!fresh) return;
      change = fresh;
      baseFiles = headFiles;
    }

    const edited = this.#steps.applyEdits(baseFiles, change.plan.edits);
    const pullRequest = await this.#ensure(change, {
      branch: `terratrim/${change.id}`,
      baseCommit: adopting ? head : change.baseCommit,
      ...renderChangePr(change),
      // When adopting there is nothing left to edit, so never send content that would undo later commits.
      files: adopting ? pick(headFiles, edited.keys()) : edited,
    });
    if (!pullRequest) return;
    this.#move(change, 'pr_open', `Opened pull request #${pullRequest.number}`, { prNumber: pullRequest.number });
  }

  /** Measures and traces a proposal again. Null if it no longer holds. */
  async #replan(change: Change, head: string, files: FileSet, reads: Reads): Promise<Change | null> {
    const { store, config, clock } = this.#options;
    const resources = await reads.resources();
    const addresses = new Set(change.recommendations.map(({ resource }) => resource.address));
    const results = await Promise.all(
      resources.filter((resource) => addresses.has(resource.address)).map((resource) => this.#evaluate(resource)),
    );
    const recommendations = results.flatMap((result) => (result.ok ? [result.recommendation] : []));
    const planned = this.#steps.planEdits({
      files,
      rootDir: config.rootDir,
      varFiles: config.varFiles,
      resources,
      recommendations,
    });
    const wanted = targets(change.recommendations).join('\n');
    const match = planned.plans.find((item) => targets(item.recommendations).join('\n') === wanted);

    this.#renewLease();
    if (match) {
      const next = {
        baseCommit: head,
        recommendations: match.recommendations.map(withoutSecrets),
        plan: match.plan,
      };
      const reason = `Planned again from ${head.slice(0, 12)}`;
      const at = clock.now();
      if (!store.replan(change.id, next, reason, at)) return null;
      this.#emit({ kind: 'transition', changeId: change.id, at, from: 'proposed', to: 'proposed', reason });
      return { ...change, ...next, reason, updatedAt: at };
    }

    const refused = results.flatMap((result) => (result.ok ? [] : [result.refusal])).concat(planned.refusals);
    const why = refused[0]?.detail ?? 'the recommendation is no longer the same';
    if (store.withdraw(change.id)) {
      this.#report('notice', `Dropped before opening a pull request: ${why}`, { changeId: change.id });
    } else {
      this.#note(
        change,
        `No longer valid (${why}), but an earlier attempt may have opened a pull request from branch terratrim/${change.id}. Close it if it exists.`,
      );
    }
    return null;
  }

  async #pollPullRequest(change: Change): Promise<void> {
    const pullRequest = await this.#options.forge.getPullRequest(required(change.prNumber, 'pull request number'));
    if (pullRequest.state === 'merged') {
      this.#move(change, 'merged', `Pull request #${pullRequest.number} was merged`, {
        mergeCommit: pullRequest.mergeCommit,
      });
    } else if (pullRequest.state === 'closed') {
      this.#move(change, 'closed', `Pull request #${pullRequest.number} was closed without merging`);
    }
  }

  async #awaitDeployment(change: Change, reads: Reads): Promise<void> {
    const { clock, config } = this.#options;
    const places = await this.#place(change, reads);
    const now = clock.now();
    const lost = places.find(({ placement }) => placement === 'elsewhere' || placement === 'gone');
    if (lost) {
      this.#move(change, 'superseded', lost.detail);
    } else if (places.every(({ placement }) => placement === 'target')) {
      this.#move(change, 'watching', 'The new size is live on every affected resource', { deployedAt: now });
    } else if (now - this.#enteredAt(change, 'merged') >= config.deployDeadlineMs) {
      const waiting = places.find(({ placement }) => placement === 'pending');
      this.#move(change, 'stalled', `Merged but not deployed in time. ${waiting?.detail ?? ''}`.trim());
    }
  }

  async #watch(change: Change, reads: Reads): Promise<void> {
    const { cloud, clock, config } = this.#options;
    const deployedAt = required(change.deployedAt, 'deployment time');
    const places = await this.#place(change, reads);
    // A value the API did not report is no proof that somebody changed it.
    const lost = places.find(({ placement }) => placement === 'elsewhere' || placement === 'gone');
    if (lost) {
      this.#move(change, 'superseded', lost.detail);
      return;
    }

    const now = clock.now();
    const results = await Promise.all(
      places.map(async ({ resource, guards }) => {
        const names = [...new Set(guards.map((guard) => guard.metric))];
        const series = await cloud.metrics(resource, names, { from: deployedAt, to: now }, config.periodSeconds);
        const { verdict, reason } = this.#steps.judge({
          guards,
          series,
          deployedAt,
          now,
          soakMs: config.soakMs,
          deadlineMs: config.watchDeadlineMs,
        });
        return { verdict, reason: `${resource.address}: ${reason}` };
      }),
    );
    const worst = (['regressed', 'waiting', 'inconclusive', 'healthy'] as const)
      .map((verdict) => results.find((result) => result.verdict === verdict))
      .find((result) => result !== undefined);
    if (worst?.verdict === 'regressed') this.#move(change, 'regressed', worst.reason);
    else if (worst?.verdict === 'inconclusive') this.#move(change, 'inconclusive', worst.reason);
    else if (worst?.verdict === 'healthy') this.#move(change, 'verified', worst.reason);
  }

  async #openRevert(change: Change, reads: Reads): Promise<void> {
    const { store, forge, config } = this.#options;
    if (config.dryRun) return;
    const { planRevert, applyEdits } = this.#steps;
    const { edits } = change.plan;
    const branch = `terratrim/${change.id}-revert`;
    const attempted = store.attempted(change.id);
    const head = await forge.headCommit();
    const [baseFiles, headFiles] = await Promise.all([reads.files(change.baseCommit), reads.files(head)]);

    // The reason may since have been replaced by a note, so take the one we regressed with.
    const cause = store.events(change.id).find((event) => event.to === 'regressed')?.reason ?? change.reason ?? '';
    let files = planRevert(baseFiles, edits, headFiles);
    if (files === null || files.size === 0) {
      const edited = applyEdits(baseFiles, edits);
      const undone = planRevert(new Map([...baseFiles, ...edited]), invert(baseFiles, edits), headFiles) !== null;
      if (undone && !attempted) {
        this.#move(
          change,
          'reverted',
          `${cause}. The Terraform already has the original value again, so apply it to restore the old size.`,
        );
        return;
      }
      if (!undone) {
        const moved = (await this.#place(change, reads)).find(
          ({ placement }) => placement === 'elsewhere' || placement === 'gone',
        );
        if (moved) {
          this.#move(change, 'superseded', `${cause}. Someone has dealt with it since: ${moved.detail}`);
          return;
        }
        const maybe = attempted ? ` An earlier attempt may have opened a pull request from branch ${branch}.` : '';
        this.#note(change, `${cause}. The edited lines have changed since, so this must be reverted by hand.${maybe}`);
        return;
      }
      // The original value is back in the base branch: our revert was opened and merged before we could record it.
      files = pick(headFiles, edited.keys());
    }

    const text = renderRevertPr({ ...change, reason: cause });
    const pullRequest = await this.#ensure(change, { branch, baseCommit: head, ...text, files });
    if (!pullRequest) return;
    this.#move(change, 'revert_open', `Opened revert pull request #${pullRequest.number}`, {
      revertPrNumber: pullRequest.number,
    });
  }

  async #pollRevert(change: Change): Promise<void> {
    const number = required(change.revertPrNumber, 'revert pull request number');
    const pullRequest = await this.#options.forge.getPullRequest(number);
    if (pullRequest.state === 'merged') this.#move(change, 'reverted', `Revert pull request #${number} was merged`);
    else if (pullRequest.state === 'closed') {
      this.#move(change, 'revert_closed', `Revert pull request #${number} was closed, so the smaller size stays`);
    }
  }

  // -------------------------------------------------------------- helpers

  /** Null if another process moved the change first. */
  async #ensure(change: Change, request: Parameters<Forge['ensurePullRequest']>[0]): Promise<PullRequest | null> {
    this.#renewLease();
    if (!this.#options.store.markAttempt(change.id, change.state)) return null;
    return this.#options.forge.ensurePullRequest(request);
  }

  /** Compares each live resource with what the change wanted. */
  #place(
    change: Change,
    reads: Reads,
  ): Promise<(Pick<Recommendation, 'resource' | 'guards'> & { placement: Placement; detail: string })[]> {
    return Promise.all(
      change.recommendations.map(async ({ resource: recorded, changes, guards }) => {
        const { cloud } = this.#options;
        let resource = recorded;
        let live = await cloud.liveAttributes(resource);
        if (live === null) {
          // Applying a change can replace the resource, which gives it a new id under the same address.
          const listed = (await reads.resources()).filter((item) => item.address === recorded.address);
          const replacement = listed.length === 1 ? listed[0] : undefined;
          if (replacement && replacement.id !== recorded.id) {
            resource = replacement;
            live = await cloud.liveAttributes(resource);
          }
          if (live === null) {
            // Between destroy and create, state still lists it. Wait for that rather than give up the watch.
            const placement: Placement = listed.length > 0 && change.state === 'merged' ? 'pending' : 'gone';
            return { resource, guards, placement, detail: `${recorded.address} no longer exists` };
          }
        }
        let placement: Placement = 'target';
        let detail = '';
        for (const { attribute, from, to } of changes) {
          const value = live[attribute];
          if (value !== undefined && String(value) === String(to)) continue;
          detail = `${resource.address} has ${attribute} ${value ?? 'unknown'}, expected ${to}`;
          // Without a known previous value we cannot tell "not applied yet" from "set by someone else".
          const untouched = value === undefined || from === null || String(value) === String(from);
          placement = untouched && (change.state === 'merged' || value === undefined) ? 'pending' : 'elsewhere';
          if (placement === 'elsewhere') break;
        }
        return { resource, guards, placement, detail };
      }),
    );
  }

  #enteredAt(change: Change, state: ChangeState): number {
    return this.#options.store.events(change.id).find((event) => event.to === state)?.at ?? change.updatedAt;
  }

  #reads(): Reads {
    const { forge, stateSource, config } = this.#options;
    return new Reads(forge, async () => {
      const documents = await stateSource.load();
      return documents.flatMap((document) => this.#steps.parseState(document, config.fallbackRegion));
    });
  }

  #move(change: Change, to: ChangeState, reason: string, patch?: ChangePatch): void {
    const at = this.#options.clock.now();
    if (!this.#options.store.transition(change.id, change.state, to, reason, at, patch)) return;
    this.#emit({ kind: 'transition', changeId: change.id, at, from: change.state, to, reason });
  }

  #note(change: Change, reason: string): void {
    if (this.#options.store.note(change.id, change.state, reason, this.#options.clock.now())) {
      this.#report('notice', reason, { changeId: change.id });
    }
  }

  #report(kind: 'notice' | 'error', text: string, about: { changeId?: string; address?: string } = {}): void {
    this.#emit({
      kind,
      at: this.#options.clock.now(),
      changeId: about.changeId ?? null,
      address: about.address ?? null,
      message: text,
    });
  }

  #emit(event: EngineEvent): void {
    try {
      this.#options.onEvent?.(event);
    } catch {
      // A broken listener must not stop the work it is only observing.
    }
  }

  /** One run at a time: calls on this engine queue up, other processes are kept out by the lease. */
  #exclusively(run: () => Promise<void>): Promise<void> {
    const result = this.#queue.then(() => this.#withLease(run));
    this.#queue = result.catch(() => {});
    return result;
  }

  async #withLease(run: () => Promise<void>): Promise<void> {
    const { store, clock } = this.#options;
    if (!store.acquireLease(this.#owner, clock.now(), LEASE_MS)) {
      this.#report('notice', 'Another process is already working on this database');
      return;
    }
    try {
      await run();
    } catch (error) {
      if (!(error instanceof LeaseLost)) throw error;
      this.#report('notice', error.message);
    } finally {
      try {
        store.releaseLease(this.#owner);
      } catch (error) {
        // It expires by itself, and throwing here would hide the error that got us here.
        this.#report('error', `Could not release the lease: ${message(error)}`);
      }
    }
  }

  #renewLease(): void {
    const { store, clock } = this.#options;
    if (!store.acquireLease(this.#owner, clock.now(), LEASE_MS)) {
      throw new LeaseLost('Stopped early: another process took over');
    }
  }
}

function saving(recommendations: readonly Recommendation[]): number {
  return recommendations.reduce((sum, item) => sum + item.monthlySavingUsd, 0);
}

/** `address -> wanted values` per resource, sorted. Independent of the current values and the commit. */
function targets(recommendations: readonly Recommendation[]): string[] {
  return recommendations
    .map(({ resource, changes }) =>
      JSON.stringify([resource.address, ...changes.map(({ attribute, to }) => `${attribute}=${to}`).sort()]),
    )
    .sort();
}

function changeId(rootDir: string, baseCommit: string, recommendations: readonly Recommendation[]): string {
  const content = JSON.stringify([rootDir, baseCommit, targets(recommendations)]);
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/** Terraform state holds database passwords in plain text. They must not reach our database or API. */
function withoutSecrets(recommendation: Recommendation): Recommendation {
  const { resource } = recommendation;
  const attributes = Object.fromEntries(
    Object.entries(resource.attributes).filter(([name]) => !SECRET_ATTRIBUTE.test(name)),
  );
  return { ...recommendation, resource: { ...resource, attributes } };
}

function sameFiles(a: FileSet, b: FileSet): boolean {
  return a === b || (a.size === b.size && [...a].every(([path, content]) => b.get(path) === content));
}

function pick(files: FileSet, paths: Iterable<string>): FileSet {
  const wanted = new Set(paths);
  return new Map([...files].filter(([path]) => wanted.has(path)));
}

/** Edits that turn the edited files back into `base`. */
function invert(base: FileSet, edits: readonly SourceEdit[]): SourceEdit[] {
  const shift = new Map<string, number>();
  return [...edits]
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map(({ file, start, end, replacement }) => {
      const offset = shift.get(file) ?? 0;
      shift.set(file, offset + replacement.length - (end - start));
      return {
        file,
        start: start + offset,
        end: start + offset + replacement.length,
        replacement: (base.get(file) ?? '').slice(start, end),
      };
    });
}

function required<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`The stored change has no ${what}`);
  return value;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
