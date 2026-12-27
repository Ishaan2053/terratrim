import { Inject, Injectable } from '@nestjs/common';
import { FORGE, type Forge } from '../../core/ports.js';
import type { Change } from '../../core/types.js';
import { ChangeRecorder } from '../change-recorder.js';
import { required } from '../proposal.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/** Waits for people to merge or close the pull request. */
@Injectable()
@HandlesState('pr_open')
export class PrOpenHandler implements StateHandler {
  constructor(
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(change: Change): Promise<void> {
    const pullRequest = await this.forge.getPullRequest(required(change.prNumber, 'pull request number'));
    if (pullRequest.state === 'merged') {
      this.recorder.move(change, 'merged', `Pull request #${pullRequest.number} was merged`, {
        mergeCommit: pullRequest.mergeCommit,
      });
    } else if (pullRequest.state === 'closed') {
      this.recorder.move(change, 'closed', `Pull request #${pullRequest.number} was closed without merging`);
    }
  }
}
