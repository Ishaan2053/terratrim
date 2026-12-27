import type { AppConfig } from '../configuration/config.js';
import { type PullRequestLink, pullRequestLink } from '../configuration/pull-request-link.js';
import type { ChangeState } from '../core/lifecycle.js';
import type { ClaimedNotification } from '../core/ports.js';
import type { AttributeChange, Change } from '../core/types.js';
import { toCents, totalSaving } from '../core/values.js';

/** What a webhook is told about a move, whatever the format. */
export interface Notification {
  /** The same for every attempt. */
  id: string;
  at: number;
  /** `owner/name` */
  repository: string;
  changeId: string;
  state: ChangeState;
  previousState: ChangeState | null;
  reason: string;
  monthlySavingUsd: number;
  resources: { address: string; region: string; changes: AttributeChange[] }[];
  pullRequest: PullRequestLink | null;
  /** Only in the message that announces it. */
  revertPullRequest: PullRequestLink | null;
}

/**
 * Takes from the change only what no longer moves once its pull request is open, so that a late attempt says the same as the
 * first. Fields are picked by name: resource attributes come from Terraform state and may be secret.
 */
export function toNotification({ id, event }: ClaimedNotification, change: Change, config: AppConfig): Notification {
  return {
    id,
    at: event.at,
    repository: config.repo ? `${config.repo.owner}/${config.repo.name}` : '',
    changeId: change.id,
    state: event.to,
    previousState: event.from,
    reason: event.reason,
    monthlySavingUsd: toCents(totalSaving(change.recommendations)),
    resources: change.recommendations.map(({ resource: { address, region }, changes }) => ({
      address,
      region,
      changes,
    })),
    pullRequest: pullRequestLink(change.prNumber, config),
    revertPullRequest: event.to === 'revert_open' ? pullRequestLink(change.revertPrNumber, config) : null,
  };
}
