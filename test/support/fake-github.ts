import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type Mode = '100644' | '100755' | '120000' | '160000' | '040000';
interface Entry {
  name: string;
  mode: Mode;
  sha: string;
}
interface Commit {
  tree: string;
  parents: string[];
  message: string;
}
interface Pull {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  state: 'open' | 'closed';
  mergedAt: string | null;
  mergeCommit: string;
  fork: boolean;
}
export interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}
export interface Reply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}
type Interception = Reply | 'cut' | undefined;
/**
 * Return a reply to replace the real one, `'cut'` to drop the connection mid-body, or nothing to carry on. A promise keeps
 * the client waiting until it settles.
 */
type Intercept = (seen: Seen) => Interception | Promise<Interception>;
export type FileSpec = string | Buffer | { mode: Mode; content?: string; sha?: string };

const TYPES = { '040000': 'tree', '160000': 'commit' } as Partial<Record<Mode, string>>;

const hash = (type: string, data: Buffer) =>
  createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex');

/** GitHub's REST git data API over a real content-addressed object store. */
export class FakeGitHub {
  readonly blobs = new Map<string, Buffer>();
  readonly trees = new Map<string, Entry[]>();
  readonly commits = new Map<string, Commit>();
  readonly refs = new Map<string, string>();
  readonly pulls: Pull[] = [];
  readonly seen: Seen[] = [];
  /** Entries a tree response may hold before it is truncated. */
  treeLimit = Number.POSITIVE_INFINITY;
  tokens = new Set(['test-token']);
  url = '';
  private before: { method: string; path: RegExp; run: Intercept; left: number }[] = [];
  private after: { method: string; path: RegExp; run: Intercept; left: number }[] = [];
  private readonly server = createServer((req, res) => void this.serve(req, res));

  async start(): Promise<void> {
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }

  /** Runs before the request takes effect. */
  onBefore(method: string, path: RegExp, run: Intercept, times = 1): void {
    this.before.push({ method, path, run, left: times });
  }

  /** Runs once the request has taken effect, so a failure here is one the client cannot tell from no effect. */
  onAfter(method: string, path: RegExp, run: Intercept, times = 1): void {
    this.after.push({ method, path, run, left: times });
  }

  count(method: string, path: RegExp): number {
    return this.seen.filter((s) => s.method === method && path.test(s.path)).length;
  }

  // ------------------------------------------------------------ git objects

  blob(data: Buffer | string): string {
    const bytes = Buffer.from(data);
    const sha = hash('blob', bytes);
    this.blobs.set(sha, bytes);
    return sha;
  }

  tree(files: Record<string, FileSpec>): string {
    const flat = new Map<string, { mode: Mode; sha: string }>();
    for (const [path, spec] of Object.entries(files)) {
      if (typeof spec === 'string' || Buffer.isBuffer(spec)) flat.set(path, { mode: '100644', sha: this.blob(spec) });
      else flat.set(path, { mode: spec.mode, sha: spec.sha ?? this.blob(spec.content ?? '') });
    }
    return this.writeTree(flat);
  }

  commit(tree: string, parents: string[], message = 'commit'): string {
    const text = `tree ${tree}\n${parents.map((p) => `parent ${p}\n`).join('')}\n${message}${this.commits.size}`;
    const sha = hash('commit', Buffer.from(text));
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }

  /** Commits `files` as the whole content of `branch`. */
  push(branch: string, files: Record<string, FileSpec>): string {
    const parent = this.refs.get(branch);
    const sha = this.commit(this.tree(files), parent ? [parent] : []);
    this.refs.set(branch, sha);
    return sha;
  }

  /** Every file on a branch, as `mode content`. */
  files(branch: string): Record<string, string> {
    const commit = this.commits.get(this.refs.get(branch) ?? '');
    const out: Record<string, string> = {};
    for (const [path, e] of this.flatten(commit!.tree)) {
      out[path] = `${e.mode} ${this.blobs.get(e.sha)?.toString('utf8') ?? e.sha}`;
    }
    return out;
  }

  addPull(pull: Partial<Pull> & { head: string }): Pull {
    const full: Pull = {
      number: this.pulls.length + 1,
      title: 't',
      body: '',
      base: 'main',
      state: 'open',
      mergedAt: null,
      mergeCommit: 'e'.repeat(40),
      fork: false,
      ...pull,
    };
    this.pulls.push(full);
    return full;
  }

  /** Somebody merges an open pull request. Nobody else may have changed the base branch since it was opened. */
  merge(number: number): void {
    const pull = this.pulls[number - 1]!;
    const [base, head] = [this.refs.get(pull.base)!, this.refs.get(pull.head)!];
    if (pull.state !== 'open' || !this.isAncestor(base, head)) throw new Error(`Cannot merge #${number}`);
    pull.mergeCommit = this.commit(this.commits.get(head)!.tree, [base, head], pull.title);
    this.refs.set(pull.base, pull.mergeCommit);
    pull.state = 'closed';
    pull.mergedAt = new Date().toISOString();
  }

  private flatten(tree: string, prefix = ''): Map<string, { mode: Mode; sha: string }> {
    const out = new Map<string, { mode: Mode; sha: string }>();
    for (const e of this.trees.get(tree) ?? []) {
      if (e.mode === '040000') for (const [p, v] of this.flatten(e.sha, `${prefix}${e.name}/`)) out.set(p, v);
      else out.set(prefix + e.name, { mode: e.mode, sha: e.sha });
    }
    return out;
  }

  private writeTree(flat: Map<string, { mode: Mode; sha: string }>): string {
    const entries: Entry[] = [];
    const dirs = new Map<string, Map<string, { mode: Mode; sha: string }>>();
    for (const [path, v] of flat) {
      const slash = path.indexOf('/');
      if (slash < 0) {
        entries.push({ name: path, ...v });
        continue;
      }
      const dir = path.slice(0, slash);
      if (!dirs.has(dir)) dirs.set(dir, new Map());
      dirs.get(dir)!.set(path.slice(slash + 1), v);
    }
    for (const [name, inner] of dirs) entries.push({ name, mode: '040000', sha: this.writeTree(inner) });
    const key = (e: Entry) => Buffer.from(e.mode === '040000' ? `${e.name}/` : e.name);
    entries.sort((a, b) => Buffer.compare(key(a), key(b)));
    const data = Buffer.concat(
      entries.flatMap((e) => [Buffer.from(`${e.mode.replace(/^0/, '')} ${e.name}\0`), Buffer.from(e.sha, 'hex')]),
    );
    const sha = hash('tree', data);
    this.trees.set(sha, entries);
    return sha;
  }

  private isAncestor(ancestor: string, of: string): boolean {
    return ancestor === of || (this.commits.get(of)?.parents ?? []).some((p) => this.isAncestor(ancestor, p));
  }

  // ------------------------------------------------------------ HTTP

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? '/', this.url);
    const seen: Seen = {
      method: req.method ?? '',
      path: decodeURIComponent(url.pathname),
      query: url.searchParams,
      headers: req.headers,
      body: chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) : {},
    };
    this.seen.push(seen);
    let reply = await this.intercept(this.before, seen);
    if (!reply) {
      const real = this.route(seen);
      reply = (await this.intercept(this.after, seen)) ?? real;
    }
    if (reply === 'cut') {
      res.writeHead(seen.method === 'POST' ? 201 : 200, {
        'content-type': 'application/json',
        'content-length': '1000',
      });
      res.write('{"sha":', () => res.destroy());
      return;
    }
    res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', ...reply.headers });
    res.end(JSON.stringify(reply.body ?? { message: 'injected' }));
  }

  private intercept(list: typeof this.before, seen: Seen): ReturnType<Intercept> {
    const hit = list.find((h) => h.left > 0 && h.method === seen.method && h.path.test(seen.path));
    if (!hit) return undefined;
    hit.left--;
    return hit.run(seen);
  }

  private route(s: Seen): Reply {
    const notFound: Reply = { status: 404, body: { message: 'Not Found' } };
    const invalid = (message: string): Reply => ({ status: 422, body: { message, errors: [] } });
    const token = /^(?:token|bearer) (.+)$/i.exec(s.headers.authorization ?? '')?.[1];
    const install = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(s.path);
    if (install && s.method === 'POST') {
      if (token?.split('.').length !== 3) return { status: 401, body: { message: 'A JSON web token is required' } };
      const minted = `ghs_installation${install[1]}`;
      this.tokens.add(minted);
      return { status: 201, body: { token: minted, expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    }
    if (!token || !this.tokens.has(token)) return { status: 401, body: { message: 'Bad credentials' } };
    const path = /^\/repos\/acme\/infra\/(.*)$/.exec(s.path)?.[1];
    if (path === undefined) return notFound;
    const rest = (prefix: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : null);

    if (s.method === 'GET') {
      const ref = rest('git/ref/heads/');
      if (ref !== null) {
        const sha = this.refs.get(ref);
        return sha ? { status: 200, body: this.refBody(ref, sha) } : notFound;
      }
      const commit = rest('git/commits/');
      if (commit !== null) {
        return this.commits.has(commit) ? { status: 200, body: this.commitBody(commit) } : notFound;
      }
      const tree = rest('git/trees/');
      if (tree !== null) return this.trees.has(tree) ? this.treeReply(tree, s.query.has('recursive')) : notFound;
      const blob = rest('git/blobs/');
      if (blob !== null) {
        const data = this.blobs.get(blob);
        if (!data) return notFound;
        // GitHub wraps base64 at 60 columns.
        const content = data.toString('base64').replace(/.{60}/g, '$&\n');
        return { status: 200, body: { sha: blob, size: data.length, encoding: 'base64', content } };
      }
      const compare = rest('compare/');
      if (compare !== null) {
        const [base, head] = compare.split('...').map((r) => this.refs.get(r) ?? r);
        if (!base || !head || !this.commits.has(base) || !this.commits.has(head)) return notFound;
        const behind = this.isAncestor(head, base);
        const ahead = this.isAncestor(base, head);
        const status = behind && ahead ? 'identical' : behind ? 'behind' : ahead ? 'ahead' : 'diverged';
        return { status: 200, body: { status } };
      }
      if (path === 'pulls') return this.listPulls(s);
      const pull = this.pulls.find((p) => String(p.number) === rest('pulls/'));
      return pull ? { status: 200, body: this.pullBody(pull, s) } : notFound;
    }

    if (path === 'git/blobs') {
      const { content, encoding } = s.body as { content: string; encoding?: 'base64' };
      return { status: 201, body: { sha: this.blob(Buffer.from(content, encoding ?? 'utf8')) } };
    }
    if (path === 'git/trees') {
      const input = s.body as { base_tree?: string; tree: { path: string; mode: Mode; sha: string }[] };
      if (input.base_tree && !this.trees.has(input.base_tree)) return notFound;
      const flat = this.flatten(input.base_tree ?? '');
      for (const e of input.tree) {
        if (!this.blobs.has(e.sha)) return invalid(`tree.sha ${e.sha} is not a valid blob`);
        flat.set(e.path, { mode: e.mode, sha: e.sha });
      }
      return { ...this.treeReply(this.writeTree(flat), false), status: 201 };
    }
    if (path === 'git/commits') {
      const input = s.body as { tree: string; parents: string[]; message: string };
      if (!this.trees.has(input.tree)) return invalid('Tree SHA does not exist');
      return { status: 201, body: this.commitBody(this.commit(input.tree, input.parents, input.message)) };
    }
    if (path === 'git/refs') {
      const { ref, sha } = s.body as { ref: string; sha: string };
      const name = ref.replace(/^refs\/heads\//, '');
      if (this.refs.has(name)) return invalid('Reference already exists');
      if (!this.commits.has(sha)) return invalid('Object does not exist');
      this.refs.set(name, sha);
      return { status: 201, body: this.refBody(name, sha) };
    }
    if (path === 'pulls') {
      const input = s.body as { title: string; body: string; head: string; base: string };
      const problem = (message: string): Reply => ({
        status: 422,
        body: { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message }] },
      });
      const head = this.refs.get(input.head);
      const base = this.refs.get(input.base);
      if (!head || !base) return problem('head or base is invalid');
      if (this.pulls.some((p) => p.head === input.head && p.state === 'open' && !p.fork)) {
        return problem(`A pull request already exists for acme:${input.head}.`);
      }
      if (this.isAncestor(head, base)) return problem(`No commits between ${input.base} and ${input.head}`);
      return { status: 201, body: this.pullBody(this.addPull(input), s) };
    }
    return notFound;
  }

  private refBody(name: string, sha: string) {
    return { ref: `refs/heads/${name}`, object: { type: 'commit', sha } };
  }

  private commitBody(sha: string) {
    const c = this.commits.get(sha)!;
    return { sha, message: c.message, tree: { sha: c.tree }, parents: c.parents.map((p) => ({ sha: p })) };
  }

  private treeReply(sha: string, recursive: boolean): Reply {
    const all: { path: string; mode: Mode; type: string; sha: string; size?: number }[] = [];
    const visit = (tree: string, prefix: string) => {
      for (const e of this.trees.get(tree) ?? []) {
        const size = this.blobs.get(e.sha)?.length;
        all.push({
          path: prefix + e.name,
          mode: e.mode,
          type: TYPES[e.mode] ?? 'blob',
          sha: e.sha,
          ...(size === undefined ? {} : { size }),
        });
        if (recursive && e.mode === '040000') visit(e.sha, `${prefix}${e.name}/`);
      }
    };
    visit(sha, '');
    return { status: 200, body: { sha, tree: all.slice(0, this.treeLimit), truncated: all.length > this.treeLimit } };
  }

  private listPulls(s: Seen): Reply {
    const state = s.query.get('state') ?? 'open';
    const head = s.query.get('head');
    const size = Math.min(Number(s.query.get('per_page') ?? 30), 100);
    const page = Number(s.query.get('page') ?? 1);
    const matches = this.pulls
      // GitHub ignores a head filter that has no `owner:` part.
      .filter((p) => (state === 'all' || p.state === state) && (!head?.includes(':') || head === `acme:${p.head}`))
      .reverse();
    const next = new URLSearchParams(s.query);
    next.set('page', String(page + 1));
    return {
      status: 200,
      body: matches.slice((page - 1) * size, page * size).map((p) => this.pullBody(p, s)),
      headers: matches.length > page * size ? { link: `<${this.url}/repos/acme/infra/pulls?${next}>; rel="next"` } : {},
    };
  }

  private pullBody(p: Pull, s: Seen) {
    return {
      number: p.number,
      html_url: `https://github.test/acme/infra/pull/${p.number}`,
      state: p.state,
      merged_at: p.mergedAt,
      // Removed from every pull request payload in API version 2026-03-10.
      ...(s.headers['x-github-api-version'] === '2022-11-28' ? { merge_commit_sha: p.mergeCommit } : {}),
      head: { ref: p.head, repo: { id: p.fork ? 2 : 1 } },
      base: { ref: p.base, repo: { id: 1 } },
    };
  }
}
