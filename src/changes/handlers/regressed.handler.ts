import { Inject, Injectable } from '@nestjs/common';
import { CHANGE_STORE, type ChangeStore, FORGE, type Forge } from '../../core/ports.js';
import type { Change } from '../../core/types.js';
import { applyEdits, planRevert } from '../../terraform/edit.js';
import { ChangeRecorder } from '../change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from '../changes.module-definition.js';
import { invert, pick } from '../file-sets.js';
import { findLost, PlacementService } from '../placement.service.js';
import { renderRevertPr } from '../pr-text.js';
import { PullRequestService } from '../pull-request.service.js';
import type { RunReads } from '../run-reads.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/** Opens the revert pull request, unless a person has already dealt with it. */
@Injectable()
@HandlesState('regressed')
export class RegressedHandler implements StateHandler {
  constructor(
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
    @Inject(PlacementService) private readonly placement: PlacementService,
    @Inject(PullRequestService) private readonly pullRequests: PullRequestService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(change: Change, reads: RunReads): Promise<void> {
    if (this.options.dryRun) return;
    const { edits } = change.plan;
    const attempted = this.store.attempted(change.id);
    const head = await this.forge.headCommit();
    const [baseFiles, headFiles] = await Promise.all([reads.files(change.baseCommit), reads.files(head)]);

    const cause = this.causeOf(change);
    let files = planRevert(baseFiles, edits, headFiles);
    if (files === null || files.size === 0) {
      const edited = applyEdits(baseFiles, edits);
      const undone = planRevert(new Map([...baseFiles, ...edited]), invert(baseFiles, edits), headFiles) !== null;
      if (!undone) return this.leaveToPeople(change, reads, cause, attempted);
      if (!attempted) {
        this.recorder.move(
          change,
          'reverted',
          `${cause}. The Terraform already has the original value again, so apply it to restore the old size.`,
        );
        return;
      }
      // The original value is back in the base branch: our revert was opened and merged before we could record it.
      files = pick(headFiles, edited.keys());
    }

    const text = renderRevertPr({ ...change, reason: cause });
    const pullRequest = await this.pullRequests.ensure(change, { baseCommit: head, ...text, files });
    if (!pullRequest) return;
    this.recorder.move(change, 'revert_open', `Opened revert pull request #${pullRequest.number}`, {
      revertPrNumber: pullRequest.number,
    });
  }

  /** The reason may since have been replaced by a note, so take the one we regressed with. */
  private causeOf(change: Change): string {
    return this.store.events(change.id).find((event) => event.to === 'regressed')?.reason ?? change.reason ?? '';
  }

  private async leaveToPeople(change: Change, reads: RunReads, cause: string, attempted: boolean): Promise<void> {
    const moved = findLost(await this.placement.locate(change, reads));
    if (moved) {
      this.recorder.move(change, 'superseded', `${cause}. Someone has dealt with it since: ${moved.detail}`);
      return;
    }
    const maybe = attempted
      ? ` An earlier attempt may have opened a pull request from branch ${this.pullRequests.branchFor(change)}.`
      : '';
    this.recorder.note(
      change,
      `${cause}. The edited lines have changed since, so this must be reverted by hand.${maybe}`,
    );
  }
}
