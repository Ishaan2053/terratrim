import { Inject, Injectable } from '@nestjs/common';
import { CHANGE_STORE, type ChangeStore } from '../core/ports.js';
import type { Change } from '../core/types.js';
import { DomainEvents } from '../events/domain-events.js';
import { WorkflowNotice } from '../events/events.js';
import { ChangeRecorder } from './change-recorder.js';
import { targets, withoutSecrets } from './proposal.js';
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
    const results = await Promise.all(
      resources
        .filter((resource) => addresses.has(resource.address))
        .map((resource) => this.evaluator.evaluate(resource)),
    );
    const recommendations = results.flatMap((result) => (result.ok ? [result.recommendation] : []));
    const planned = this.planner.plan({ files, resources, recommendations });
    const wanted = targets(change.recommendations).join('\n');
    const match = planned.plans.find((item) => targets(item.recommendations).join('\n') === wanted);

    this.lease.renew();
    if (match) {
      const next = {
        baseCommit: head,
        recommendations: match.recommendations.map(withoutSecrets),
        plan: match.plan,
      };
      return this.recorder.replan(change, next, `Planned again from ${head.slice(0, 12)}`);
    }

    const refused = results.flatMap((result) => (result.ok ? [] : [result.refusal])).concat(planned.refusals);
    this.drop(change, refused[0]?.detail ?? 'the recommendation is no longer the same');
    return null;
  }

  private drop(change: Change, why: string): void {
    if (this.store.withdraw(change.id)) {
      const message = `Dropped before opening a pull request: ${why}`;
      this.events.publish(new WorkflowNotice(message, { changeId: change.id }));
      return;
    }
    const branch = this.pullRequests.branchFor(change);
    this.recorder.note(
      change,
      `No longer valid (${why}), but an earlier attempt may have opened a pull request from branch ${branch}. Close it if it exists.`,
    );
  }
}
