import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Octokit } from '@octokit/rest';
import { vi } from 'vitest';
import type { FileSet } from '../../src/core/types.js';
import { createOctokit } from '../../src/github/auth.js';

const API = 'https://api.github.com';

export type MergeMethod = 'merge' | 'squash' | 'rebase';

interface Wait {
  side: 'before' | 'after';
  path: RegExp;
  reached: () => void;
}

/**
 * A real repository on GitHub.com. Each instance works on a base branch of its own and leaves the default branch alone.
 * Requests can go through a local proxy, which can keep an answer back while the test kills the program that waits for it.
 */
export class LiveGitHub {
  readonly base = `live-${randomBytes(6).toString('hex')}`;
  readonly owner: string;
  readonly repo: string;
  readonly octokit: Octokit;
  proxyUrl = '';
  private readonly waits: Wait[] = [];
  private readonly server = createServer((req, res) => {
    this.forward(req, res).catch(() => res.destroy());
  });

  constructor(
    readonly slug: string,
    readonly token: string,
  ) {
    const [owner = '', repo = ''] = slug.split('/');
    this.owner = owner;
    this.repo = repo;
    this.octokit = createOctokit({ token });
  }

  async open(files: FileSet): Promise<this> {
    const { data } = await this.octokit.rest.repos.get(this.at);
    // Closed pull requests cannot be deleted, so a mistyped name must not leave them where others can see them.
    if (!data.private) throw new Error(`${this.slug} is public. The live test only writes to a private repository`);
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    this.proxyUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    const tree = await this.octokit.rest.git.createTree({
      ...this.at,
      tree: [...files].map(([path, content]) => ({ path, mode: '100644', type: 'blob', content })),
    });
    // The name makes the commit unique, and with it the ids and branches of the changes that are based on it.
    const message = `Start of ${this.base}`;
    const commit = await this.octokit.rest.git.createCommit({ ...this.at, message, tree: tree.data.sha, parents: [] });
    await this.createBranch(this.base, commit.data.sha);
    return this;
  }

  /** Deletes the branches of this run. GitHub keeps the pull requests. */
  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
    const heads = (await this.pulls()).map(({ head }) => head.ref);
    for (const branch of new Set([...heads, this.base])) {
      await this.octokit.rest.git.deleteRef({ ...this.at, ref: `heads/${branch}` }).catch((error) => {
        // The repository may delete merged branches by itself.
        if (error.status !== 422 && error.status !== 404) throw error;
      });
    }
  }

  get at(): { owner: string; repo: string } {
    return { owner: this.owner, repo: this.repo };
  }

  async createBranch(name: string, sha: string): Promise<void> {
    await this.octokit.rest.git.createRef({ ...this.at, ref: `refs/heads/${name}`, sha });
  }

  /** All pull requests of this run, oldest first. */
  async pulls() {
    const { data } = await this.octokit.rest.pulls.list({ ...this.at, base: this.base, state: 'all', per_page: 100 });
    return data.sort((a, b) => a.number - b.number);
  }

  async files(branch = this.base): Promise<Record<string, string>> {
    const { data } = await this.octokit.rest.git.getTree({ ...this.at, tree_sha: branch, recursive: '1' });
    const blobs = data.tree.filter(({ type }) => type === 'blob');
    const read = blobs.map(async ({ path, sha }) => {
      const blob = await this.octokit.rest.git.getBlob({ ...this.at, file_sha: sha });
      return [path, Buffer.from(blob.data.content, 'base64').toString('utf8')] as const;
    });
    return Object.fromEntries(await Promise.all(read));
  }

  /** Somebody merges it. GitHub needs a moment to find out whether a new pull request can be merged. */
  async merge(number: number, method: MergeMethod): Promise<void> {
    await vi.waitFor(() => this.octokit.rest.pulls.merge({ ...this.at, pull_number: number, merge_method: method }), {
      timeout: 30_000,
      interval: 2_000,
    });
  }

  /** Resolves when the next pull request is about to be created, or has been, and then never answers that request. */
  holdNextPullRequest(side: 'before' | 'after'): Promise<void> {
    return new Promise((reached) => {
      this.waits.push({ side, path: /\/pulls$/, reached });
    });
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { method = 'GET', url = '/' } = req;
    const { host: _host, connection: _connection, 'content-length': _length, ...headers } = req.headers;
    const at = method === 'POST' ? this.waits.findIndex(({ path }) => path.test(url)) : -1;
    const wait = at < 0 ? undefined : this.waits.splice(at, 1)[0];
    if (wait?.side === 'before') return wait.reached();
    const reply = await fetch(API + url, {
      method,
      headers: headers as Record<string, string>,
      ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
    });
    const body = Buffer.from(await reply.arrayBuffer());
    if (wait) {
      if (reply.status !== 201) throw new Error(`GitHub answered ${reply.status}`);
      return wait.reached();
    }
    // fetch has already unpacked the body.
    const skipped = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection']);
    res.writeHead(reply.status, Object.fromEntries([...reply.headers].filter(([name]) => !skipped.has(name))));
    res.end(body);
  }
}
