export type ChangeState =
  | 'proposed'
  | 'pr_open'
  | 'closed'
  | 'merged'
  | 'stalled'
  | 'watching'
  | 'verified'
  | 'inconclusive'
  | 'superseded'
  | 'regressed'
  | 'revert_open'
  | 'reverted'
  | 'revert_closed';

/**
 * Every move a change may make.
 *
 * `regressed` can end without our revert: as `reverted` if the old size is already back, as `superseded` if someone chose
 * another size. `merged` can regress, because an apply may reach only some of the resources. `stalled` was deployed
 * nowhere; `inconclusive` had too little data to judge.
 */
export const LIFECYCLE: Readonly<Record<ChangeState, readonly ChangeState[]>> = {
  proposed: ['pr_open'],
  pr_open: ['merged', 'closed'],
  merged: ['watching', 'regressed', 'stalled', 'reverted', 'superseded'],
  watching: ['verified', 'regressed', 'inconclusive', 'reverted', 'superseded'],
  regressed: ['revert_open', 'reverted', 'superseded'],
  revert_open: ['reverted', 'revert_closed'],
  closed: ['pr_open', 'merged'],
  stalled: [],
  verified: [],
  inconclusive: [],
  superseded: [],
  reverted: [],
  revert_closed: ['revert_open', 'reverted'],
};

export const STATES = Object.keys(LIFECYCLE) as ChangeState[];
/** Finished, unless somebody reopens the pull request. The change no longer keeps its resources from other proposals. */
const REOPENABLE_STATES: readonly ChangeState[] = ['closed', 'revert_closed'];
/** States with a next step. Each needs a handler. */
export const HANDLED_STATES: readonly ChangeState[] = STATES.filter((state) => LIFECYCLE[state].length > 0);
/** States the workflow still has something to do in. */
export const ACTIVE_STATES: readonly ChangeState[] = HANDLED_STATES.filter(
  (state) => !REOPENABLE_STATES.includes(state),
);
export const TERMINAL_STATES: readonly ChangeState[] = STATES.filter((state) => !ACTIVE_STATES.includes(state));
