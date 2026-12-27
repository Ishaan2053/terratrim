import { Inject, Injectable } from '@nestjs/common';
import { FORGE, type Forge } from '../../core/ports.js';
import type { Change } from '../../core/types.js';
import { ChangeRecorder } from '../change-recorder.js';
import { required } from '../proposal.js';
import { HandlesState, type StateHandler } from '../state-handler.js';

/** Waits for people to merge or close the revert. */
@Injectable()
@HandlesState('revert_open')
export class RevertOpenHandler implements StateHandler {
  constructor(
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  async handle(change: Change): Promise<void> {
    const number = required(change.revertPrNumber, 'revert pull request number');
    const pullRequest = await this.forge.getPullRequest(number);
    if (pullRequest.state === 'merged') {
      this.recorder.move(change, 'reverted', `Revert pull request #${number} was merged`);
    } else if (pullRequest.state === 'closed') {
      this.recorder.move(
        change,
        'revert_closed',
        `Revert pull request #${number} was closed, so the smaller size stays`,
      );
    }
  }
}
