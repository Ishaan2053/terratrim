import { Inject, Injectable } from '@nestjs/common';
import { CHANGE_STORE, type ChangeStore, CLOCK, type Clock, FORGE, type Forge } from '../../core/ports.js';
import { DAY_MS } from '../../core/time.js';
import type { Change } from '../../core/types.js';
import { applyEdits, planRevert } from '../../terraform/edit.js';
import { ChangeRecorder } from '../change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from '../changes.module-definition.js';
import { pick, sameFiles } from '../file-sets.js';
import { renderChangePr } from '../pr-text.js';
import { tooSmall } from '../proposal.js';
import { ProposalRefresher } from '../proposal-refresher.js';
import { PullRequestService } from '../pull-request.service.js';
import type { RunReads } from '../run-reads.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/** A proposal older than this is measured again before we ask anyone to review it. */
const MAX_PROPOSAL_AGE_MS = DAY_MS;

/** Opens the pull request, once the plan fits the current source. */
@Injectable()
@HandlesState('proposed')
export class ProposedHandler implements StateHandler {
  constructor(
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
    @Inject(ProposalRefresher) private readonly refresher: ProposalRefresher,
    @Inject(PullRequestService) private readonly pullRequests: PullRequestService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(proposed: Change, reads: RunReads): Promise<void> {
    const attempted = this.store.attempted(proposed.id);
    // The minimum may have been raised since the scan. What was attempted already is finished all the same.
    const small = attempted ? null : tooSmall(proposed.recommendations, this.options.minMonthlySavingUsd);
    if (small !== null) return this.refresher.drop(proposed, small);

    const stale = this.clock.now() - proposed.updatedAt > MAX_PROPOSAL_AGE_MS;
    if (this.options.dryRun) {
      // Nothing is opened, but findings are still shown to people, so they must not go stale.
      if (stale) await this.refresher.refresh(proposed, reads, await this.forge.headCommit());
      return;
    }
    // An earlier attempt may already have opened its pull request, so finishing it does not add one.
    if (!attempted && this.store.ids(['pr_open']).length >= this.options.maxOpenPrs) return;

    let change = proposed;
    const head = await this.forge.headCommit();
    const headFiles = await reads.files(head);
    let baseFiles = await reads.files(change.baseCommit);
    let adopting = false;

    const moved = !sameFiles(baseFiles, headFiles);
    if (moved && attempted && planRevert(baseFiles, change.plan.edits, headFiles) !== null) {
      // Our edit is already in the base branch: the pull request was opened and merged before we could record it.
      adopting = true;
    } else if (moved || stale) {
      const fresh = await this.refresher.refresh(change, reads, head);
      if (!fresh) return;
      change = fresh;
      baseFiles = headFiles;
    }

    const edited = applyEdits(baseFiles, change.plan.edits);
    const pullRequest = await this.pullRequests.ensure(change, {
      baseCommit: adopting ? head : change.baseCommit,
      ...renderChangePr(change),
      // When adopting there is nothing left to edit, so never send content that would undo later commits.
      files: adopting ? pick(headFiles, edited.keys()) : edited,
    });
    if (!pullRequest) return;
    this.recorder.move(change, 'pr_open', `Opened pull request #${pullRequest.number}`, {
      prNumber: pullRequest.number,
    });
  }
}
