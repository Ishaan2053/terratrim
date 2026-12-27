import { Inject, Injectable } from '@nestjs/common';
import {
  BranchUnusableError,
  CHANGE_STORE,
  type ChangeStore,
  FORGE,
  type Forge,
  type OpenPullRequest,
  type PullRequest,
} from '../core/ports.js';
import type { Change } from '../core/types.js';
import { DomainEvents } from '../events/domain-events.js';
import { WorkflowNotice } from '../events/events.js';
import { WorkflowLease } from './workflow-lease.js';

/**
 * Opens at most one pull request per change and state, however often the process dies. The branch name is a function of
 * what is stored, so a restart asks for the same branch again and finds what the earlier attempt left there.
 */
@Injectable()
export class PullRequestService {
  constructor(
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(WorkflowLease) private readonly lease: WorkflowLease,
    @Inject(DomainEvents) private readonly events: DomainEvents,
  ) {}

  /** Null if there is none to record yet: another process moved the change, or its branch had to be given up. */
  async ensure(change: Change, request: Omit<OpenPullRequest, 'branch'>): Promise<PullRequest | null> {
    this.lease.renew();
    if (!this.store.markAttempt(change.id, change.state)) return null;
    const abandoned = this.store.abandonedBranches(change.id);
    const branch = branchName(change, abandoned);
    try {
      return await this.forge.ensurePullRequest({ ...request, branch });
    } catch (error) {
      if (!(error instanceof BranchUnusableError)) throw error;
      // The forge has just looked: this branch has no pull request, so moving on cannot lead to a second one. That only
      // holds while nobody else works on the change, hence the lease.
      this.lease.renew();
      if (this.store.abandonBranch(change.id, change.state, abandoned)) {
        const next = branchName(change, abandoned + 1);
        this.events.publish(
          new WorkflowNotice(
            `${error.message}. The next attempt uses ${next}, and ${branch} can be deleted if it exists`,
            {
              changeId: change.id,
            },
          ),
        );
      }
      return null;
    }
  }

  /** What an earlier attempt opened without being able to record it. Branches given up before are known to have none. */
  findAttempted(change: Change): Promise<PullRequest | null> {
    return this.forge.findPullRequest(this.branchFor(change));
  }

  /** The branch that the current attempt uses, or would use. */
  branchFor(change: Change): string {
    return branchName(change, this.store.abandonedBranches(change.id));
  }
}

function branchName({ id, state }: Change, abandoned: number): string {
  const name = state === 'regressed' ? `terratrim/${id}-revert` : `terratrim/${id}`;
  return abandoned === 0 ? name : `${name}-${abandoned + 1}`;
}
