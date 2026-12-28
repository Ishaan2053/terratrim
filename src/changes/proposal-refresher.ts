import { Inject, Injectable } from '@nestjs/common';
import { mapLimit, PARALLEL_READS } from '../core/concurrency.js';
import { CHANGE_STORE, type ChangeStore } from '../core/ports.js';
import type { Change } from '../core/types.js';
import { DomainEvents } from '../events/domain-events.js';
import { WorkflowNotice } from '../events/events.js';
import { ChangeRecorder } from './change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';
import { targets, tooSmall, withoutSecrets } from './proposal.js';
import { PullRequestService } from './pull-request.service.js';
import { ResourceEvaluator } from './resource-evaluator.js';
import type { RunReads } from './run-reads.js';
import { SourcePlanner } from './source-planner.js';
import { WorkflowLease } from './workflow-lease.js';

/** Measures and traces a proposal again, and drops it if it no longer holds. */
@Injectable()
export class ProposalRefresher {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
    @Inject(ResourceEvaluator) private readonly evaluator: ResourceEvaluator,
    @Inject(SourcePlanner) private readonly planner: SourcePlanner,
    @Inject(PullRequestService) private readonly pullRequests: PullRequestService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
    @Inject(WorkflowLease) private readonly lease: WorkflowLease,
    @Inject(DomainEvents) private readonly events: DomainEvents,
  ) {}

  /** The proposal as planned from the commit `head`. Null if it no longer holds. */
  async refresh(change: Change, reads: RunReads, head: string): Promise<Change | null> {
    const files = await reads.files(head);
    const resources = await reads.resources();
    const addresses = new Set(change.recommendations.map(({ resource }) => resource.address));
    const resizes = this.evaluator.resizes();
    const covered = resources.filter((resource) => addresses.has(resource.address));
    const results = await mapLimit(covered, PARALLEL_READS, (resource) => this.evaluator.evaluate(resource, resizes));
    const recommendations = results.flatMap((result) => (result.ok ? [result.recommendation] : []));
    const planned = await this.planner.plan({ files, resources, recommendations });
    const wanted = targets(change.recommendations).join('\n');
    const match = planned.plans.find((item) => targets(item.recommendations).join('\n') === wanted);

    this.lease.renew();
    const small = match ? tooSmall(match.recommendations, this.options.minMonthlySavingUsd) : null;
    if (match && small === null) {
      const next = {
        baseCommit: head,
        recommendations: match.recommendations.map(withoutSecrets),
        plan: match.plan,
      };
      return this.recorder.replan(change, next, `Planned again from ${head.slice(0, 12)}`);
    }

    const refused = results.flatMap((result) => (result.ok ? [] : [result.refusal])).concat(planned.refusals);
    await this.drop(change, small ?? refused[0]?.detail ?? 'the recommendation is no longer the same');
    return null;
  }

  /** Forgets a proposal, unless an earlier attempt turns out to have opened its pull request. */
  async drop(change: Change, why: string): Promise<void> {
    if (!this.store.attempted(change.id)) {
      if (this.store.withdraw(change.id)) this.announce(change, `Dropped before opening a pull request: ${why}`);
      return;
    }
    const branch = this.pullRequests.branchFor(change);
    const abandoned = this.store.abandonedBranches(change.id);
    const pullRequest = await this.pullRequests.findAttempted(change);
    // What the forge said only holds while nobody else works on the change.
    this.lease.renew();
    if (pullRequest) {
      const { number } = pullRequest;
      const reason = `Found pull request #${number} from an earlier attempt, but it is no longer valid (${why}). Close it if you agree`;
      this.recorder.move(change, 'pr_open', reason, { prNumber: number });
    } else if (this.store.withdrawAttempted(change.id, abandoned)) {
      this.announce(
        change,
        `Dropped, as no pull request had been opened: ${why}. Branch ${branch} can be deleted if it exists`,
      );
    }
  }

  private announce(change: Change, message: string): void {
    this.events.publish(new WorkflowNotice(message, { changeId: change.id }));
  }
}
