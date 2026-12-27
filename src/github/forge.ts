import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { BranchUnusableError, type Forge, type OpenPullRequest, type PullRequest } from '../core/ports.js';
import type { FileSet, UnreadFile } from '../core/types.js';
import { decodeText, fileSet, isTerraformPath, symbolicLink, tooLarge } from '../terraform/files.js';

export interface GitHubForgeConfig {
  owner: string;
  repo: string;
  baseBranch: string;
  /** Not used to filter reads: local modules may live outside it. */
  rootDir: string;
}

export interface GitHubForgeOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  concurrency?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  /** Tree requests allowed when a repository is too big for one listing. */
  maxTreeRequests?: number;
  /** A longer rate-limit wait is reported as an error, so that one call cannot block for an hour. */
  maxWaitMs?: number;
}

export class ForgeError extends Error {
  override readonly name = 'ForgeError';
  constructor(
    message: string,
    /** HTTP status, or null if GitHub never gave a usable answer. */
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

/** A path that cannot be edited in the given tree. */
class NotAFile extends ForgeError {}

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
}

interface Reply<T> {
  status: number;
  data: T;
}

interface CallOptions {
  /** Repeat after a failure that may or may not have taken effect. */
  repeatable: boolean;
  created?: boolean;
}

const READ: CallOptions = { repeatable: true };
/** Git objects are unreachable until a ref points at them, so writing one twice has no visible effect. */
const WRITE_OBJECT: CallOptions = { repeatable: true, created: true };
const WRITE_ONCE: CallOptions = { repeatable: false, created: true };

const ATTEMPTS = 4;
const LOOKUPS = 4;

export class GitHubForge implements Forge {
  /** Later API versions drop `merge_commit_sha` from pull requests. */
  private readonly repo: { owner: string; repo: string; headers: Record<string, string> };
  private readonly slug: string;
  private readonly options: Required<GitHubForgeOptions>;
  /** Content of the blobs in the last read. A blob never changes, so a rescan only fetches what is new. */
  private blobs = new Map<string, string | UnreadFile>();

  constructor(
    private readonly octokit: Octokit,
    private readonly config: GitHubForgeConfig,
    options: GitHubForgeOptions = {},
  ) {
    this.slug = `${config.owner}/${config.repo}`;
    this.repo = { owner: config.owner, repo: config.repo, headers: { 'x-github-api-version': '2022-11-28' } };
    this.options = {
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      now: Date.now,
      concurrency: 8,
      maxFiles: 2_000,
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 32 * 1024 * 1024,
      maxTreeRequests: 1_000,
      maxWaitMs: 120_000,
      ...options,
    };
  }

  async headCommit(): Promise<string> {
    const { baseBranch } = this.config;
    const head = await this.branchHead(baseBranch);
    if (!head) throw new ForgeError(`Branch ${baseBranch} not found in ${this.slug}, or no access to it`, 404);
    return head;
  }

  async readFiles(commit: string): Promise<FileSet> {
    const { maxFiles, maxFileBytes, maxTotalBytes, concurrency } = this.options;
    const { tree } = await this.commit(commit);
    const all = (await this.listTree(tree)).sort((a, b) => (a.path < b.path ? -1 : 1));
    const files = all.filter(isTerraformFile);
    const links = all.filter(isLink);
    if (files.length > maxFiles) {
      throw new ForgeError(`${this.slug} has ${files.length} Terraform files; the limit is ${maxFiles}`);
    }
    if (links.length > maxFiles) {
      throw new ForgeError(`${this.slug} has ${links.length} symbolic links; the limit is ${maxFiles}`);
    }
    const readable = files.filter(({ size = 0 }) => size <= maxFileBytes);
    const total = readable.reduce((sum, { size = 0 }) => sum + size, 0);
    if (total > maxTotalBytes) {
      throw new ForgeError(`Terraform files in ${this.slug} total ${total} bytes; the limit is ${maxTotalBytes}`);
    }

    const unique = new Map([...readable, ...links].map((e) => [e.sha, e.path]));
    const blobs = new Map<string, string | UnreadFile>();
    await eachLimit([...unique], concurrency, async ([sha, path]) => {
      blobs.set(sha, this.blobs.get(sha) ?? (await this.readBlob(sha, path)));
    });
    this.blobs = blobs;

    const texts = new Map<string, string>();
    const unread = new Map<string, UnreadFile>();
    for (const { path, sha } of files) {
      const content = blobs.get(sha) ?? tooLarge(maxFileBytes);
      if (typeof content === 'string') texts.set(path, content);
      else unread.set(path, content);
    }
    for (const { path, sha } of links) {
      const target = blobs.get(sha);
      unread.set(path, symbolicLink(typeof target === 'string' ? resolveLink(path, target) : null));
    }
    return fileSet(texts, { unread, repository: { name: this.slug, baseBranch: this.config.baseBranch } });
  }

  async ensurePullRequest(request: OpenPullRequest): Promise<PullRequest> {
    const existing = await this.lookUpPullRequest(request.branch);
    if (existing) return existing;

    try {
      const head = await this.branchHead(request.branch);
      if (head) await this.verifyBranch(request, head);
      else await this.createBranch(request);
      return await this.createPullRequest(request);
    } catch (error) {
      if (!(error instanceof BranchUnusableError)) throw error;
      // The caller will give up this branch for good, so be sure that the list was not just lagging.
      const late = await this.findPullRequest(request.branch);
      if (late) return late;
      throw error;
    }
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    const pr = await this.call(`read pull request #${number}`, READ, () =>
      this.octokit.rest.pulls.get({ ...this.repo, pull_number: number }),
    );
    const state = pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
    return {
      number: pr.number,
      url: pr.html_url,
      state,
      // Until it is merged this field holds a throwaway test merge.
      mergeCommit: state === 'merged' ? (pr.merge_commit_sha ?? null) : null,
    };
  }

  /** Looks several times, because the list can lag behind the write that made the pull request. */
  async findPullRequest(branch: string): Promise<PullRequest | null> {
    for (let i = 0; i < LOOKUPS; i++) {
      if (i > 0) await this.options.sleep(1_000 * 2 ** (i - 1));
      const existing = await this.lookUpPullRequest(branch);
      if (existing) return existing;
    }
    return null;
  }

  // ------------------------------------------------------------ pull requests

  private async lookUpPullRequest(branch: string): Promise<PullRequest | null> {
    const found: { number: number; rank: number }[] = [];
    const perPage = 100;
    for (let page = 1; ; page++) {
      const pulls = await this.call(`look up pull requests for ${branch}`, READ, () =>
        this.octokit.rest.pulls.list({
          ...this.repo,
          state: 'all',
          head: `${this.config.owner}:${branch}`,
          per_page: perPage,
          page,
        }),
      );
      for (const pr of pulls) {
        // Checked again here because a fork owned by the same account can use the same branch name.
        if (pr.head.ref !== branch || pr.head.repo?.id !== pr.base.repo.id) continue;
        found.push({ number: pr.number, rank: pr.state === 'open' ? 0 : pr.merged_at ? 1 : 2 });
      }
      if (pulls.length < perPage) break;
    }
    const best = found.sort((a, b) => a.rank - b.rank || b.number - a.number)[0];
    return best ? this.getPullRequest(best.number) : null;
  }

  private async createPullRequest(request: OpenPullRequest): Promise<PullRequest> {
    try {
      const pr = await this.call('create the pull request', WRITE_ONCE, () =>
        this.octokit.rest.pulls.create({
          ...this.repo,
          title: request.title,
          body: request.body,
          head: request.branch,
          base: this.config.baseBranch,
        }),
      );
      return { number: pr.number, url: pr.html_url, state: 'open', mergeCommit: null };
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      const ambiguous = error.status === null || error.status >= 500;
      const duplicate = error.status === 422 && /already exists/i.test(error.message);
      if (error.status === 422 && /no commits between/i.test(error.message)) {
        throw new BranchUnusableError(`Branch ${request.branch} holds nothing that is not in the base branch already`);
      }
      if (!ambiguous && !duplicate) throw error;
      const existing = await this.findPullRequest(request.branch);
      if (existing) return existing;
      throw error;
    }
  }

  // ------------------------------------------------------------ branches

  private async createBranch(request: OpenPullRequest): Promise<void> {
    const base = await this.commit(request.baseCommit);
    const tree = await this.writeTree(base.tree, request.files);
    if (tree === base.tree) throw new BranchUnusableError(`${request.branch} would not change any file`);

    // No author or committer: GitHub then uses the token's owner or the App.
    const commit = await this.call('create the commit', WRITE_OBJECT, () =>
      this.octokit.rest.git.createCommit({
        ...this.repo,
        message: request.commitMessage,
        tree,
        parents: [request.baseCommit],
      }),
    );
    try {
      await this.call(`create branch ${request.branch}`, WRITE_ONCE, () =>
        this.octokit.rest.git.createRef({ ...this.repo, ref: `refs/heads/${request.branch}`, sha: commit.sha }),
      );
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      const unsure = error.status === null || error.status >= 500 || error.status === 422;
      const head = unsure ? await this.branchHead(request.branch) : null;
      if (!head) throw error;
      if (head !== commit.sha) await this.verifyBranch(request, head);
    }
  }

  /**
   * Accepts a branch left by an earlier attempt only if it is one commit holding exactly our files. The base branch may
   * have moved since then, so the commit is checked against its own parent.
   */
  private async verifyBranch(request: OpenPullRequest, head: string): Promise<void> {
    const refuse = (why: string) =>
      new BranchUnusableError(`Branch ${request.branch} already exists without a pull request and ${why}`);

    const { tree, parents } = await this.commit(head);
    const parent = parents[0];
    if (parent === undefined || parents.length > 1) throw refuse('is not a single commit on the base branch');
    if (parent !== request.baseCommit) {
      const { status } = await this.call('compare the branch with the base', READ, () =>
        this.octokit.rest.repos.compareCommitsWithBasehead({
          ...this.repo,
          basehead: `${this.config.baseBranch}...${parent}`,
          per_page: 1,
        }),
      );
      if (status !== 'behind' && status !== 'identical') throw refuse('has other commits');
    }
    let expected: string;
    try {
      expected = await this.writeTree((await this.commit(parent)).tree, request.files);
    } catch (error) {
      // The file we want to edit now did not exist when the branch was made.
      if (error instanceof NotAFile) throw refuse('has different content');
      throw error;
    }
    if (tree !== expected) throw refuse('has different content');
  }

  private async branchHead(branch: string): Promise<string | null> {
    try {
      const ref = await this.call(`read branch ${branch}`, READ, () =>
        this.octokit.rest.git.getRef({ ...this.repo, ref: `heads/${branch}` }),
      );
      return ref.object.sha;
    } catch (error) {
      if (error instanceof ForgeError && error.status === 404) return null;
      throw error;
    }
  }

  // ------------------------------------------------------------ git objects

  private async commit(sha: string): Promise<{ tree: string; parents: string[] }> {
    const commit = await this.call(`read commit ${sha}`, READ, () =>
      this.octokit.rest.git.getCommit({ ...this.repo, commit_sha: sha }),
    );
    return { tree: commit.tree.sha, parents: commit.parents.map((p) => p.sha) };
  }

  private async tree(sha: string, recursive: boolean): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const data = await this.call(`read tree ${sha}`, READ, () =>
      // Any value of `recursive`, even "false", turns it on.
      this.octokit.rest.git.getTree({ ...this.repo, tree_sha: sha, ...(recursive ? { recursive: '1' } : {}) }),
    );
    return { entries: data.tree, truncated: data.truncated };
  }

  /** Lists everything below `root`, splitting into subdirectories only where GitHub truncates. */
  private async listTree(root: string): Promise<TreeEntry[]> {
    const { maxTreeRequests, concurrency } = this.options;
    const out: TreeEntry[] = [];
    let requests = 0;
    const read = (sha: string, recursive: boolean) => {
      if (++requests > maxTreeRequests) {
        throw new ForgeError(`${this.slug} is too large to list within ${maxTreeRequests} requests`);
      }
      return this.tree(sha, recursive);
    };

    let level = [{ sha: root, prefix: '' }];
    while (level.length > 0) {
      const next: typeof level = [];
      await eachLimit(level, concurrency, async ({ sha, prefix }) => {
        const full = await read(sha, true);
        if (!full.truncated) {
          for (const e of full.entries) out.push({ ...e, path: prefix + e.path });
          return;
        }
        const flat = await read(sha, false);
        if (flat.truncated) throw new ForgeError(`Directory ${prefix || '/'} in ${this.slug} is too large to list`);
        for (const e of flat.entries) {
          if (e.type !== 'tree') out.push({ ...e, path: prefix + e.path });
          else if (e.path !== '.terraform') next.push({ sha: e.sha, prefix: `${prefix}${e.path}/` });
        }
      });
      level = next;
    }
    return out;
  }

  private async readBlob(sha: string, path: string): Promise<string | UnreadFile> {
    const blob = await this.call(`read ${path}`, READ, () =>
      this.octokit.rest.git.getBlob({ ...this.repo, file_sha: sha }),
    );
    if (blob.encoding !== 'base64') throw new ForgeError(`${path} came back with encoding ${blob.encoding}`);
    const bytes = Buffer.from(blob.content, 'base64');
    // Node's base64 decoder skips bad input, so only the hash proves that we have the whole file.
    if (blobSha(bytes, sha.length) !== sha) throw new ForgeError(`${path} does not match its hash ${sha}`);
    return decodeText(bytes);
  }

  /** Writes `files` over `baseTree` and returns the new tree's hash. */
  private async writeTree(baseTree: string, files: FileSet): Promise<string> {
    if (files.size === 0) throw new ForgeError('No files to change');
    const directories = new Map<string, Promise<TreeEntry[]>>();
    const list = (sha: string) => {
      const known = directories.get(sha);
      if (known) return known;
      const loading = this.tree(sha, false).then((t) => {
        if (t.truncated) throw new ForgeError(`Directory ${sha} in ${this.slug} is too large to list`);
        return t.entries;
      });
      directories.set(sha, loading);
      return loading;
    };

    const entries: { path: string; mode: '100644' | '100755'; type: 'blob'; sha: string }[] = [];
    for (const [path, text] of files) {
      if (!text.isWellFormed()) throw new ForgeError(`New content of ${path} is not valid Unicode`);
      const mode = await this.fileMode(baseTree, path, list);
      const bytes = Buffer.from(text, 'utf8');
      const blob = await this.call(`upload ${path}`, WRITE_OBJECT, () =>
        this.octokit.rest.git.createBlob({ ...this.repo, content: bytes.toString('base64'), encoding: 'base64' }),
      );
      if (blobSha(bytes, blob.sha.length) !== blob.sha) throw new ForgeError(`GitHub stored ${path} incorrectly`);
      entries.push({ path, mode, type: 'blob', sha: blob.sha });
    }
    const tree = await this.call('create the tree', WRITE_OBJECT, () =>
      this.octokit.rest.git.createTree({ ...this.repo, base_tree: baseTree, tree: entries }),
    );
    return tree.sha;
  }

  private async fileMode(
    root: string,
    path: string,
    list: (sha: string) => Promise<TreeEntry[]>,
  ): Promise<'100644' | '100755'> {
    const parts = path.split('/');
    let sha = root;
    for (const [i, part] of parts.entries()) {
      const entry = (await list(sha)).find((e) => e.path === part);
      const last = i === parts.length - 1;
      if (last && entry && isRegularFile(entry)) return entry.mode === '100755' ? '100755' : '100644';
      if (last || entry?.type !== 'tree') break;
      sha = entry.sha;
    }
    throw new NotAFile(`${path} is not a regular file in the base commit`);
  }

  // ------------------------------------------------------------ requests

  private async call<T>(what: string, options: CallOptions, send: () => Promise<Reply<T>>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      let failure: Failure;
      try {
        const reply = await send();
        // Octokit hands back a string, without an error, when a body is cut short or is not JSON.
        if (typeof reply.data !== 'object' || reply.data === null) {
          failure = { status: null, message: 'incomplete or unexpected response', headers: {} };
        } else if (options.created && reply.status !== 201) {
          // fetch turns a redirected POST into a GET, which happens when a repository was renamed.
          throw new ForgeError(`Could not ${what}: ${this.slug} seems to have been renamed or moved`, reply.status);
        } else {
          return reply.data;
        }
      } catch (error) {
        if (error instanceof ForgeError) throw error;
        failure = describe(error);
      }

      const wait = this.retryDelay(failure, options, attempt);
      const { status, message } = failure;
      const label = `Could not ${what} in ${this.slug}: ${message}${status === null ? '' : ` (HTTP ${status})`}`;
      if (wait === null || attempt >= ATTEMPTS) throw new ForgeError(label, status);
      if (wait > this.options.maxWaitMs) {
        throw new ForgeError(`${label}. GitHub asks to wait ${Math.ceil(wait / 1000)}s before retrying`, status);
      }
      await this.options.sleep(wait);
    }
  }

  /** Null means do not retry. */
  private retryDelay({ status, message, headers }: Failure, options: CallOptions, attempt: number): number | null {
    const retryAfter = this.parseRetryAfter(headers['retry-after']);
    const exhausted = headers['x-ratelimit-remaining'] === '0';
    const limited =
      status === 429 ||
      (status === 403 && (retryAfter !== null || exhausted || /secondary rate limit|abuse detection/i.test(message)));
    if (limited) {
      // A limited request was turned away before it did anything, so even a write is safe to repeat.
      if (retryAfter !== null) return retryAfter;
      const reset = Number(headers['x-ratelimit-reset']);
      if (exhausted && reset > 0) return Math.max(0, reset * 1000 - this.options.now()) + 1_000;
      return 60_000 * 2 ** (attempt - 1);
    }
    if (!options.repeatable || (status !== null && status < 500)) return null;
    return retryAfter ?? 1_000 * 2 ** (attempt - 1);
  }

  private parseRetryAfter(value: string | undefined): number | null {
    if (!value) return null;
    const seconds = Number(value);
    const ms = Number.isNaN(seconds) ? Date.parse(value) - this.options.now() : seconds * 1000;
    return Number.isNaN(ms) ? null : Math.max(0, ms);
  }
}

interface Failure {
  /** Null when no usable answer arrived. */
  status: number | null;
  message: string;
  headers: Record<string, string | undefined>;
}

/** Copies out the safe parts of an Octokit error, leaving behind the request it carries. */
function describe(error: unknown): Failure {
  const e = error as {
    status?: unknown;
    message?: unknown;
    response?: { headers?: Record<string, string | undefined> };
  };
  // A programming or key-parsing error has no status and must not be mistaken for a network failure.
  if (typeof e?.status !== 'number') throw error;
  return {
    // Octokit reports network failures as status 500 with no response.
    status: e.response ? e.status : null,
    message: String(e.message),
    headers: e.response?.headers ?? {},
  };
}

function isRegularFile(entry: TreeEntry): boolean {
  return entry.type === 'blob' && entry.mode.startsWith('100');
}

function isTerraformFile(entry: TreeEntry): boolean {
  return isRegularFile(entry) && isTerraformPath(entry.path);
}

function isLink({ mode, path }: TreeEntry): boolean {
  return mode === '120000' && !path.split('/').some((part) => part === '.terraform' || part === 'node_modules');
}

/** Where a link leads, relative to the repository. Null if that is outside of it. */
function resolveLink(path: string, target: string): string | null {
  if (posix.isAbsolute(target)) return null;
  const resolved = posix.join(posix.dirname(path), target).replace(/(?<=.)\/$/, '');
  return resolved === '..' || resolved.startsWith('../') ? null : resolved;
}

function blobSha(bytes: Buffer, length: number): string {
  return createHash(length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
}

/** Runs `work` with bounded concurrency and starts nothing new after a failure. */
async function eachLimit<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  let failed = false;
  const worker = async () => {
    for (const item of queue) {
      if (failed) return;
      try {
        await work(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
