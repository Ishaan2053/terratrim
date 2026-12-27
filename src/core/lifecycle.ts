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
 * Every move a change may make. A state with no exits is terminal.
 *
 * `regressed` can end without our revert: as `reverted` if the source already has the old value, as `superseded` if
 * someone resized the resource by hand. `stalled` was never deployed; `inconclusive` had too little data to judge.
 */
export const LIFECYCLE: Readonly<Record<ChangeState, readonly ChangeState[]>> = {
  proposed: ['pr_open'],
  pr_open: ['merged', 'closed'],
  merged: ['watching', 'stalled', 'superseded'],
  watching: ['verified', 'regressed', 'inconclusive', 'superseded'],
  regressed: ['revert_open', 'reverted', 'superseded'],
  revert_open: ['reverted', 'revert_closed'],
  closed: [],
  stalled: [],
  verified: [],
  inconclusive: [],
  superseded: [],
  reverted: [],
  revert_closed: [],
};

export const STATES = Object.keys(LIFECYCLE) as ChangeState[];
export const TERMINAL_STATES: readonly ChangeState[] = STATES.filter((state) => LIFECYCLE[state].length === 0);
/** States the workflow still has something to do in. */
export const ACTIVE_STATES: readonly ChangeState[] = STATES.filter((state) => LIFECYCLE[state].length > 0);
