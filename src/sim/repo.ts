import { createHash } from 'node:crypto';
import { BranchUnusableError, type Forge, type OpenPullRequest, type PullRequest } from '../core/ports.js';
import type { FileSet } from '../core/types.js';
import { merge3 } from '../text/diff.js';

interface Commit {
  id: string;
  parent: string | null;
  files: FileSet;
}

export interface SimPullRequest extends PullRequest {
  request: OpenPullRequest;
}

/** A pretend GitHub repository. People act on it through these methods; the workflow only gets `forge`. */
export class SimRepo {
  readonly #commits = new Map<string, Commit>();
  readonly #pulls: SimPullRequest[] = [];
  #main: string;
  readonly forge: Forge;

  constructor(files: FileSet) {
    this.#main = this.#commit(null, files, 'Initial commit');
    this.forge = Object.freeze<Forge>({
      headCommit: async () => this.#main,
      readFiles: async (commit) => new Map(this.#get(commit).files),
      ensurePullRequest: async (request) => this.#ensure(request),
      getPullRequest: async (number) => view(this.pull(number)),
      findPullRequest: async (branch) => {
        const found = this.#pulls.find((pull) => pull.request.branch === branch);
        return found ? view(found) : null;
      },
    });
  }

  get files(): FileSet {
    return this.#get(this.#main).files;
  }

  get pulls(): readonly SimPullRequest[] {
    return this.#pulls;
  }

  pull(number: number): SimPullRequest {
    const pull = this.#pulls[number - 1];
    if (!pull) throw new Error(`No pull request #${number}`);
    return pull;
  }

  /** Files before and after, for the ones the pull request touches. */
  changes(number: number): { path: string; before: string; after: string }[] {
    const { request } = this.pull(number);
    const base = this.#get(request.baseCommit).files;
    return [...request.files].map(([path, after]) => ({ path, before: base.get(path) ?? '', after }));
  }

  /** Someone else's commit on the base branch. */
  push(changes: Record<string, string>): void {
    this.#main = this.#commit(this.#main, new Map([...this.files, ...Object.entries(changes)]), 'Push');
  }

  merge(number: number): void {
    const pull = this.pull(number);
    if (pull.state !== 'open') throw new Error(`Pull request #${number} is ${pull.state}`);
    const merged = new Map(this.files);
    for (const { path, before, after } of this.changes(number)) {
      const content = merge3(before, merged.get(path) ?? '', after);
      if (content === null) throw new Error(`Pull request #${number} conflicts in ${path}`);
      merged.set(path, content);
    }
    this.#main = this.#commit(this.#main, merged, pull.request.commitMessage);
    pull.state = 'merged';
    pull.mergeCommit = this.#main;
  }

  close(number: number): void {
    const pull = this.pull(number);
    if (pull.state !== 'open') throw new Error(`Pull request #${number} is ${pull.state}`);
    pull.state = 'closed';
  }

  #ensure(request: OpenPullRequest): PullRequest {
    const existing = this.#pulls.find((pull) => pull.request.branch === request.branch);
    if (existing) return view(existing);
    const base = this.#get(request.baseCommit).files;
    // GitHub refuses these too, and a simulator that accepted them would hide a bug.
    for (const path of request.files.keys()) if (!base.has(path)) throw new Error(`${path} is not in the base commit`);
    this.#commit(request.baseCommit, new Map([...base, ...request.files]), request.commitMessage);
    if ([...request.files].every(([path, content]) => base.get(path) === content)) {
      throw new BranchUnusableError(`${request.branch} would not change any file`);
    }
    const number = this.#pulls.length + 1;
    const pull: SimPullRequest = {
      number,
      url: `https://github.example/shop/infra/pull/${number}`,
      state: 'open',
      mergeCommit: null,
      request: { ...request, files: new Map(request.files) },
    };
    this.#pulls.push(pull);
    return view(pull);
  }

  #get(id: string): Commit {
    const commit = this.#commits.get(id);
    if (!commit) throw new Error(`No commit ${id}`);
    return commit;
  }

  #commit(parent: string | null, files: FileSet, message: string): string {
    const id = createHash('sha1')
      .update(JSON.stringify([parent, message, [...files]]))
      .digest('hex');
    this.#commits.set(id, { id, parent, files: new Map(files) });
    return id;
  }
}

function view({ number, url, state, mergeCommit }: PullRequest): PullRequest {
  return { number, url, state, mergeCommit };
}
