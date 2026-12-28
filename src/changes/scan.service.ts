import { Inject, Injectable } from '@nestjs/common';
import { mapLimit, PARALLEL_READS, Pace } from '../core/concurrency.js';
import { ACTIVE_STATES, type ChangeState, TERMINAL_STATES } from '../core/lifecycle.js';
import { CHANGE_STORE, type ChangeStore, CLOCK, type Clock, FORGE, type Forge } from '../core/ports.js';
import type { Change, FileSet, ManagedResource, Recommendation, Refusal, RuleResult } from '../core/types.js';
import { messageOf, totalSaving } from '../core/values.js';
import { DomainEvents } from '../events/domain-events.js';
import { WorkflowFailure, WorkflowNotice } from '../events/events.js';
import { keyOf } from '../terraform/addresses.js';
import type { PlanOutput } from '../terraform/trace.js';
import { ChangeRecorder } from './change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';
import { NeighbourService } from './neighbour.service.js';
import { changeId, decisions, tooSmall, withoutSecrets } from './proposal.js';
import { ResourceEvaluator } from './resource-evaluator.js';
import { type RunReads, RunReadsFactory } from './run-reads.js';
import type { RunSummary } from './run-summary.js';
import { SourcePlanner } from './source-planner.js';
import { WorkflowLease } from './workflow-lease.js';

/** People said no, or the size proved too small. Asking again would be noise. */
const REJECTED_STATES: readonly ChangeState[] = ['closed', 'reverted', 'revert_closed'];

/** Looks for savings and records them as proposed changes. */
@Injectable()
export class ScanService {
  constructor(
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
    @Inject(WorkflowLease) private readonly lease: WorkflowLease,
    @Inject(RunReadsFactory) private readonly reads: RunReadsFactory,
    @Inject(ResourceEvaluator) private readonly evaluator: ResourceEvaluator,
    @Inject(SourcePlanner) private readonly planner: SourcePlanner,
    @Inject(NeighbourService) private readonly neighbours: NeighbourService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
    @Inject(DomainEvents) private readonly events: DomainEvents,
  ) {}

  /**
   * Rejects if state or source cannot be read at all, or the root module is missing. A resource that fails is reported and skipped. Null if another
   * process is at work.
   */
  scan(): Promise<RunSummary | null> {
    return this.lease.exclusively(() => this.run());
  }

  private async run(): Promise<RunSummary> {
    const reads = this.reads.create();
    const resources = await reads.resources();
    const baseCommit = await this.forge.headCommit();
    const files = await reads.files(baseCommit);
    // Before any metric is read, which takes the longest.
    this.planner.check(files);

    const busy = this.busyAddresses();
    const idle = resources.filter((resource) => !busy.has(resource.address));
    const { recommendations, refusals } = await this.evaluateAll(idle);
    // Every resource is passed, not only the idle ones, so the planner can see who else shares a value.
    const planned = await this.planner.plan({ files, resources, recommendations });
    const { candidates, belowMinimum } = this.toCandidates(planned.plans, baseCommit);
    const slots = await this.freeSlots(reads, files);

    this.lease.renew();
    this.store.saveRefusals([...refusals, ...planned.refusals, ...belowMinimum], this.clock.now());
    await this.propose(candidates, slots);
    return { checked: idle.length, failed: refusals.filter(({ code }) => code === 'evaluation-failed').length };
  }

  private async evaluateAll(resources: ManagedResource[]) {
    const recommendations: Recommendation[] = [];
    const refusals: Refusal[] = [];
    const resizes = this.evaluator.resizes();
    const results = await mapLimit(resources, PARALLEL_READS, (resource, index) => {
      if (index % PARALLEL_READS === 0) this.lease.renew();
      return this.evaluateSafely(resource, resizes);
    });
    for (const result of results) {
      if (result.ok) recommendations.push(result.recommendation);
      else refusals.push(result.refusal);
    }
    return { recommendations, refusals };
  }

  private async evaluateSafely(resource: ManagedResource, resizes: ReadonlyMap<string, number>): Promise<RuleResult> {
    try {
      return await this.evaluator.evaluate(resource, resizes);
    } catch (error) {
      const { address } = resource;
      const detail = `Could not be evaluated: ${messageOf(error)}`;
      this.events.publish(new WorkflowFailure(detail, { address }));
      return { ok: false, refusal: { address, code: 'evaluation-failed', detail } };
    }
  }

  /** Largest saving first. */
  private toCandidates(plans: PlanOutput['plans'], baseCommit: string) {
    const { minMonthlySavingUsd, rootDir } = this.options;
    const candidates: Change[] = [];
    const belowMinimum: Refusal[] = [];
    // One moment for the whole scan: changes are listed by age, and within a scan the largest saving must come first.
    const now = this.clock.now();
    for (const { recommendations, plan } of plans) {
      const detail = tooSmall(recommendations, minMonthlySavingUsd);
      if (detail !== null) {
        for (const { resource } of recommendations) {
          belowMinimum.push({ address: resource.address, code: 'no-saving', detail });
        }
        continue;
      }
      candidates.push({
        id: changeId(rootDir, baseCommit, recommendations),
        state: 'proposed',
        createdAt: now,
        updatedAt: now,
        baseCommit,
        recommendations: recommendations.map(withoutSecrets),
        plan,
        prNumber: null,
        mergeCommit: null,
        deployedAt: null,
        revertPrNumber: null,
        reason: `Saves about $${totalSaving(recommendations).toFixed(2)} a month`,
      });
    }
    candidates.sort(
      (a, b) => totalSaving(b.recommendations) - totalSaving(a.recommendations) || (a.id < b.id ? -1 : 1),
    );
    return { candidates, belowMinimum };
  }

  /** How many more pull requests may be proposed. A proposal that waits for a neighbour leaves its place to others. */
  private async freeSlots(reads: RunReads, head: FileSet): Promise<number> {
    // A dry run opens nothing, so there is no reason to hide findings behind the limit.
    if (this.options.dryRun) return Infinity;
    const open = this.neighbours.open();
    let slots = this.options.maxOpenPrs - this.store.ids(['pr_open']).length;
    for (const proposal of this.store.list({ states: ['proposed'] })) {
      if (slots <= 0) break;
      // One that cannot be compared keeps its place. The next tick reports why.
      const other = await this.neighbours.blocking(proposal, reads, head, open).catch(() => undefined);
      if (!other) slots--;
    }
    return slots;
  }

  private async propose(candidates: Change[], slots: number): Promise<void> {
    // Read again: a long scan may have outlived the list it started from.
    const taken = this.busyAddresses();
    const rejected = this.rejected();
    let free = slots;
    let postponed = 0;
    let declined = 0;
    const pace = new Pace();
    for (const change of candidates) {
      await pace.pause();
      if (change.plan.affected.some((address) => taken.has(address))) continue;
      if (decisions(change.recommendations).some((decision) => rejected.has(decision))) declined++;
      else if (free <= 0) postponed++;
      else if (this.recorder.propose(change)) free--;
    }
    if (postponed > 0) {
      const message = `Findings waiting until fewer than ${this.options.maxOpenPrs} pull requests are open: ${postponed}`;
      this.events.publish(new WorkflowNotice(message));
    }
    if (declined > 0) {
      const message = `Findings left out because they were closed or reverted before: ${declined}`;
      this.events.publish(new WorkflowNotice(message));
    }
  }

  /** Also of a change that went on without the resource that somebody rolled back. */
  private rejected(): Set<string> {
    return new Set(
      this.store.list({ states: TERMINAL_STATES }).flatMap(({ id, state, recommendations }) => {
        if (REJECTED_STATES.includes(state)) return decisions(recommendations);
        const undone = this.store.deployments(id).filter(({ rolledBack }) => rolledBack);
        const keys = new Set(undone.map(({ key }) => key));
        return decisions(recommendations.filter(({ resource }) => keys.has(keyOf(resource))));
      }),
    );
  }

  private busyAddresses(): Set<string> {
    const active = this.store.list({ states: ACTIVE_STATES });
    return new Set(
      active.flatMap((change) => [
        ...change.plan.affected,
        ...change.recommendations.map(({ resource }) => resource.address),
      ]),
    );
  }
}
