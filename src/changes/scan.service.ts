import { Inject, Injectable } from '@nestjs/common';
import { ACTIVE_STATES, type ChangeState } from '../core/lifecycle.js';
import { CHANGE_STORE, type ChangeStore, CLOCK, type Clock, FORGE, type Forge } from '../core/ports.js';
import type { Change, ManagedResource, Recommendation, Refusal, RuleResult } from '../core/types.js';
import { messageOf, totalSaving } from '../core/values.js';
import { DomainEvents } from '../events/domain-events.js';
import { WorkflowFailure, WorkflowNotice } from '../events/events.js';
import type { PlanOutput } from '../terraform/trace.js';
import { ChangeRecorder } from './change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';
import { changeId, targets, withoutSecrets } from './proposal.js';
import { ResourceEvaluator } from './resource-evaluator.js';
import { RunReadsFactory } from './run-reads.js';
import { SourcePlanner } from './source-planner.js';
import { WorkflowLease } from './workflow-lease.js';

const PARALLEL_READS = 8;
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
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
    @Inject(DomainEvents) private readonly events: DomainEvents,
  ) {}

  /** Rejects if state or source cannot be read at all. A resource that fails is reported and skipped. */
  scan(): Promise<void> {
    return this.lease.exclusively(() => this.run());
  }

  private async run(): Promise<void> {
    const reads = this.reads.create();
    const resources = await reads.resources();
    const baseCommit = await this.forge.headCommit();
    const files = await reads.files(baseCommit);

    const busy = this.busyAddresses();
    const { recommendations, refusals } = await this.evaluateAll(
      resources.filter((resource) => !busy.has(resource.address)),
    );
    // Every resource is passed, not only the idle ones, so the planner can see who else shares a value.
    const planned = this.planner.plan({ files, resources, recommendations });
    const { candidates, tooSmall } = this.toCandidates(planned.plans, baseCommit);

    this.lease.renew();
    this.store.saveRefusals([...refusals, ...planned.refusals, ...tooSmall], this.clock.now());
    this.propose(candidates);
  }

  private async evaluateAll(resources: ManagedResource[]) {
    const recommendations: Recommendation[] = [];
    const refusals: Refusal[] = [];
    for (let start = 0; start < resources.length; start += PARALLEL_READS) {
      this.lease.renew();
      const batch = resources.slice(start, start + PARALLEL_READS);
      for (const result of await Promise.all(batch.map((resource) => this.evaluateSafely(resource)))) {
        if (result.ok) recommendations.push(result.recommendation);
        else refusals.push(result.refusal);
      }
    }
    return { recommendations, refusals };
  }

  private async evaluateSafely(resource: ManagedResource): Promise<RuleResult> {
    try {
      return await this.evaluator.evaluate(resource);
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
    const tooSmall: Refusal[] = [];
    // One moment for the whole scan: changes are listed by age, and within a scan the largest saving must come first.
    const now = this.clock.now();
    for (const { recommendations, plan } of plans) {
      const total = totalSaving(recommendations);
      if (total < minMonthlySavingUsd) {
        const detail = `Saves about $${total.toFixed(2)} a month, below the configured minimum of $${minMonthlySavingUsd}`;
        for (const { resource } of recommendations) {
          tooSmall.push({ address: resource.address, code: 'no-saving', detail });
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
        reason: `Saves about $${total.toFixed(2)} a month`,
      });
    }
    candidates.sort(
      (a, b) => totalSaving(b.recommendations) - totalSaving(a.recommendations) || (a.id < b.id ? -1 : 1),
    );
    return { candidates, tooSmall };
  }

  private propose(candidates: Change[]): void {
    const { dryRun, maxOpenPrs } = this.options;
    // Read again: a long scan may have outlived the list it started from.
    const taken = this.busyAddresses();
    const rejected = new Set(
      this.store.list({ states: REJECTED_STATES }).flatMap((change) => targets(change.recommendations)),
    );
    // A dry run opens nothing, so there is no reason to hide findings behind the limit.
    let slots = dryRun ? Infinity : maxOpenPrs - this.store.ids(['proposed', 'pr_open']).length;
    let postponed = 0;
    let declined = 0;
    for (const change of candidates) {
      if (change.plan.affected.some((address) => taken.has(address))) continue;
      if (targets(change.recommendations).some((target) => rejected.has(target))) declined++;
      else if (slots <= 0) postponed++;
      else if (this.recorder.propose(change)) slots--;
    }
    if (postponed > 0) {
      const message = `Findings waiting until fewer than ${maxOpenPrs} pull requests are open: ${postponed}`;
      this.events.publish(new WorkflowNotice(message));
    }
    if (declined > 0) {
      const message = `Findings left out because they were closed or reverted before: ${declined}`;
      this.events.publish(new WorkflowNotice(message));
    }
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
