import { Inject, Injectable } from '@nestjs/common';
import {
  CHANGE_STORE,
  type ChangeStore,
  CLOCK,
  type Clock,
  FORGE,
  type Forge,
  type PullRequest,
} from '../core/ports.js';
import { DAY_MS } from '../core/time.js';
import type { Change } from '../core/types.js';
import { ChangeRecorder } from './change-recorder.js';

/** Closing by mistake or to run CI again is put right within days, and every closed pull request costs a request per tick. */
const REOPEN_WINDOW_MS = 30 * DAY_MS;

/** Notices when people change their mind about a pull request they closed. */
@Injectable()
export class ReopenedPullRequestService {
  constructor(
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ChangeRecorder) private readonly recorder: ChangeRecorder,
  ) {}

  /** The pull request if it is no longer closed and the change can still go on. `change` must have just been closed. */
  async find(change: Change, number: number): Promise<PullRequest | null> {
    if (this.clock.now() - change.updatedAt > REOPEN_WINDOW_MS) return null;
    const pullRequest = await this.forge.getPullRequest(number);
    if (pullRequest.state === 'closed') return null;
    const newer = this.newerThan(change);
    if (!newer) return pullRequest;
    // Two changes to one resource could not tell whose size they are watching.
    this.recorder.note(
      change,
      `Pull request #${number} was reopened, but this change stays closed: change ${newer.id} is newer and covers the same resources`,
    );
    return null;
  }

  private newerThan({ createdAt, plan }: Change): Change | undefined {
    const affected = new Set(plan.affected);
    return this.store
      .list()
      .find((other) => other.createdAt > createdAt && other.plan.affected.some((address) => affected.has(address)));
  }
}
