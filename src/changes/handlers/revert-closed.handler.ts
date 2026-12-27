import { Inject, Injectable } from '@nestjs/common';
import type { Change } from '../../core/types.js';
import { ChangeRecorder } from '../change-recorder.js';
import { required } from '../proposal.js';
import { ReopenedPullRequestService } from '../reopened-pull-request.service.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/** Takes the change up again if people reopen its revert. */
@Injectable()
@HandlesState('revert_closed')
export class RevertClosedHandler implements StateHandler {
  constructor(
    @Inject(ReopenedPullRequestService) private readonly reopened: ReopenedPullRequestService,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(change: Change): Promise<void> {
    const pullRequest = await this.reopened.find(change, required(change.revertPrNumber, 'revert pull request number'));
    if (pullRequest?.state === 'open') {
      this.recorder.move(change, 'revert_open', `Revert pull request #${pullRequest.number} was reopened`);
    } else if (pullRequest?.state === 'merged') {
      this.recorder.move(change, 'reverted', `Revert pull request #${pullRequest.number} was reopened and merged`);
    }
  }
}
