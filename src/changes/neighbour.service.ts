import { Inject, Injectable } from '@nestjs/common';
import type { ChangeState } from '../core/lifecycle.js';
import { CHANGE_STORE, type ChangeStore } from '../core/ports.js';
import type { Change, FileSet } from '../core/types.js';
import { applyEdits, type SourceChange, wouldConflict } from '../terraform/edit.js';
import { invert } from './file-sets.js';
import type { RunReads } from './run-reads.js';

/** A regressed change opens its revert next. Reverts never wait, so proposals make room for them. */
export const REVERTING: readonly ChangeState[] = ['regressed', 'revert_open'];

/** Finds pull requests that git could not merge together, so that the second one opens after the first is done. */
@Injectable()
export class NeighbourService {
  constructor(@Inject(CHANGE_STORE) private readonly store: ChangeStore) {}

  /** Changes with an open pull request, or one that may exist already or opens next. */
  open(): Change[] {
    const attempted = this.store.ids(['proposed']).filter((id) => this.store.attempted(id));
    return [...this.store.ids(['pr_open', ...REVERTING]), ...attempted].flatMap((id) => this.read(id) ?? []);
  }

  /** A row that is unreadable must not hold up every proposal. Its own turn in the workflow reports it. */
  private read(id: string): Change | null {
    try {
      return this.store.get(id);
    } catch {
      return null;
    }
  }

  /** The change that `change` has to wait for. None if its own pull request may exist already: that must be finished. */
  async blocking(change: Change, reads: RunReads, head: FileSet, open = this.open()): Promise<Change | undefined> {
    if (this.store.attempted(change.id)) return undefined;
    const { edits } = change.plan;
    const paths = new Set(edits.map(({ file }) => file));
    for (const other of open) {
      if (!other.plan.edits.some(({ file }) => paths.has(file))) continue;
      const own = { files: await reads.files(change.baseCommit), edits };
      if (wouldConflict(head, own, pending(other, await reads.files(other.baseCommit)))) return other;
    }
    return undefined;
  }
}

/** What the pull request of the change edits, and in which files. */
function pending({ state, plan: { edits } }: Change, base: FileSet): SourceChange {
  if (!REVERTING.includes(state)) return { files: base, edits };
  return { files: new Map([...base, ...applyEdits(base, edits)]), edits: invert(base, edits) };
}
