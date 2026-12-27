import { Inject, Injectable } from '@nestjs/common';
import { CHANGE_STORE, type ChangeStore, FORGE, type Forge } from '../../core/ports.js';
import type { Change, FileSet } from '../../core/types.js';
import { messageOf } from '../../core/values.js';
import { applyEdits, planRevert } from '../../terraform/edit.js';
import { blockAddress, type ConsumerSearch } from '../../terraform/find-consumers.js';
import { ChangeRecorder } from '../change-recorder.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from '../changes.module-definition.js';
import { invert, pick } from '../file-sets.js';
import { PlacementService } from '../placement.service.js';
import { deployedOf, endingOf } from '../places.js';
import { renderRevertPr } from '../pr-text.js';
import { PullRequestService } from '../pull-request.service.js';
import type { RunReads } from '../run-reads.js';
import { SourcePlanner } from '../source-planner.js';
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
    @Inject(SourcePlanner) private readonly planner: SourcePlanner,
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

    const text = renderRevertPr({ ...change, reason: cause }, this.newConsumers(change, baseFiles, headFiles));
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

  /** Resources that came to use the edited value after our change. Not knowing them must not hold up the revert. */
  private newConsumers({ plan, recommendations }: Change, baseFiles: FileSet, headFiles: FileSet): ConsumerSearch {
    const known = new Set(recommendations.map(({ resource }) => blockAddress(resource)));
    try {
      const { addresses, problems } = this.planner.consumers(headFiles, baseFiles, plan);
      return { addresses: addresses.filter((address) => !known.has(address)), problems };
    } catch (error) {
      return { addresses: [], problems: [messageOf(error)] };
    }
  }

  private async leaveToPeople(change: Change, reads: RunReads, cause: string, attempted: boolean): Promise<void> {
    const places = await this.placement.locate(change, reads);
    if (deployedOf(places).length === 0) {
      const { state, reason } = endingOf(places);
      this.recorder.move(change, state, `${cause}. Someone has dealt with it since: ${reason}`);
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
