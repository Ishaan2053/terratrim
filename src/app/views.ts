import type { EngineStore } from '../change/store.js';
import { LIFECYCLE } from '../change/store.js';
import type { Change, ChangeState } from '../core/types.js';
import type { AppConfig } from './config.js';

export const STATES = Object.keys(LIFECYCLE) as ChangeState[];

/** One damaged row must not take the whole page down, so it is reported beside the rest. */
export function readChanges(
  store: EngineStore,
  states: readonly ChangeState[] = STATES,
): { changes: Change[]; unreadable: string[] } {
  const changes: Change[] = [];
  const unreadable: string[] = [];
  for (const id of store.ids(states)) {
    try {
      const change = store.get(id);
      if (change) changes.push(change);
    } catch {
      unreadable.push(id);
    }
  }
  return { changes, unreadable };
}

export const savingOf = (change: Change): number =>
  Math.round(change.recommendations.reduce((sum, item) => sum + item.monthlySavingUsd, 0) * 100) / 100;

/** Fields are picked by name: resource attributes and tags come from Terraform state and stay out of the API. */
export function changeSummary(change: Change, config: AppConfig) {
  return {
    id: change.id,
    state: change.state,
    reason: change.reason,
    monthlySavingUsd: savingOf(change),
    resources: change.recommendations.map(({ resource, changes }) => ({
      address: resource.address,
      region: resource.region,
      changes,
    })),
    pullRequest: pullRequest(change.prNumber, config),
    revertPullRequest: pullRequest(change.revertPrNumber, config),
    createdAt: iso(change.createdAt),
    updatedAt: iso(change.updatedAt),
    deployedAt: change.deployedAt === null ? null : iso(change.deployedAt),
  };
}

export function changeDetail(change: Change, store: EngineStore, config: AppConfig) {
  return {
    ...changeSummary(change, config),
    baseCommit: change.baseCommit,
    mergeCommit: change.mergeCommit,
    trail: change.plan.trail,
    evidence: change.recommendations.map(({ resource, evidence, caveats, guards }) => ({
      address: resource.address,
      evidence,
      caveats,
      guards,
    })),
    events: store.events(change.id).map(({ at, from, to, reason }) => ({ at: iso(at), from, to, reason })),
  };
}

function pullRequest(number: number | null, { repo, githubUrl }: AppConfig) {
  if (number === null || !repo) return null;
  // The API of GitHub Enterprise Server lives below the address people open in a browser.
  const site = (githubUrl ?? 'https://github.com').replace(/\/api\/v3\/?$/, '').replace(/\/+$/, '');
  return { number, url: `${site}/${repo.owner}/${repo.name}/pull/${number}` };
}

const iso = (at: number): string => new Date(at).toISOString();
