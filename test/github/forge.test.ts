import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BranchUnusableError, type OpenPullRequest } from '../../src/core/ports.js';
import { createOctokit } from '../../src/github/auth.js';
import { GitHubForge, type GitHubForgeOptions } from '../../src/github/forge.js';
import { FakeGitHub } from '../support/fake-github.js';

const NOW = Date.UTC(2026, 0, 1);
let hub: FakeGitHub;
let sleeps: number[];

beforeEach(async () => {
  hub = new FakeGitHub();
  sleeps = [];
  await hub.start();
});
afterEach(() => hub.stop());

function forge(options: GitHubForgeOptions = {}, token = 'test-token'): GitHubForge {
  return new GitHubForge(
    createOctokit({ token }, { baseUrl: hub.url }),
    { owner: 'acme', repo: 'infra', baseBranch: 'main', rootDir: 'live' },
    {
      now: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ...options,
    },
  );
}

const read = async (options?: GitHubForgeOptions) => {
  const f = forge(options);
  return Object.fromEntries(await f.readFiles(await f.headCommit()));
};

it('fake server hashes objects like git', () => {
  expect(hub.blob('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  expect(hub.tree({})).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
});

describe('headCommit', () => {
  it('returns the head of the base branch', async () => {
    const sha = hub.push('main', { 'a.tf': '' });
    hub.push('other', { 'b.tf': '' });
    expect(await forge().headCommit()).toBe(sha);
  });

  it('names the branch and repository when missing, without retrying', async () => {
    await expect(forge().headCommit()).rejects.toThrow(/Branch main not found in acme\/infra/);
    expect(hub.seen).toHaveLength(1);
  });
});

describe('readFiles', () => {
  it('reads Terraform files anywhere in the repo and nothing else', async () => {
    hub.push('main', {
      'live/main.tf': 'a',
      'live/prod.auto.tfvars': 'b',
      'live/z.auto.tfvars.json': '{}',
      'live/main.tofu': 'c',
      'modules/api/gen.tf.json': '{}',
      'empty.tf': '',
      'run.tf': { mode: '100755', content: 'x' },
      'README.md': 'no',
      'live/.terraform/modules/x/main.tf': 'no',
      'live/.terraform.lock.hcl': 'no',
      'state.tfstate': 'no',
      'link.tf': { mode: '120000', content: 'live/main.tf' },
      'sub.tf': { mode: '160000', sha: 'a'.repeat(40) },
      'dir.tf/notes.txt': 'no',
    });
    expect(await read()).toEqual({
      'live/main.tf': 'a',
      'live/prod.auto.tfvars': 'b',
      'live/z.auto.tfvars.json': '{}',
      'live/main.tofu': 'c',
      'modules/api/gen.tf.json': '{}',
      'empty.tf': '',
      'run.tf': 'x',
    });
  });

  it('keeps BOM, CRLF and non-ASCII text, including content longer than one base64 line', async () => {
    const text = `\uFEFF# größe 🚀\r\n${'x = 1\r\n'.repeat(50)}`;
    hub.push('main', { 'a.tf': text });
    expect((await read())['a.tf']).toBe(text);
  });

  it('carries on without files it cannot read, and says which', async () => {
    hub.push('main', { 'a.tf': '1', 'bad.tf': Buffer.from([0x61, 0xff]), 'big.tf.json': '12345' });
    const f = forge({ maxFileBytes: 4, maxTotalBytes: 4 });
    const files = await f.readFiles(await f.headCommit());
    expect([...files]).toEqual([['a.tf', '1']]);
    expect(Object.fromEntries(files.unread!)).toEqual({
      'bad.tf': { reason: 'not valid UTF-8', text: 'a\uFFFD' },
      'big.tf.json': { reason: 'larger than 4 bytes' },
    });
    expect(hub.count('GET', /git\/blobs/)).toBe(2);
  });

  it('reports symbolic links with the place they lead to', async () => {
    const link = (content: string) => ({ mode: '120000' as const, content });
    hub.push('main', {
      'prod/main.tf': 'a',
      'prod/c.auto.tfvars': link('../shared/c.tfvars'),
      'shared/c.tfvars': 'b',
      staging: link('./prod/'),
      top: link('.'),
      'live/up.tf': link('../../elsewhere/x.tf'),
      abs: link('/etc'),
      'prod/.terraform/modules': link('../../shared'),
    });
    const f = forge();
    const files = await f.readFiles(await f.headCommit());
    expect([...files.keys()]).toEqual(['prod/main.tf', 'shared/c.tfvars']);
    expect(Object.fromEntries(files.unread!)).toEqual({
      'prod/c.auto.tfvars': { reason: 'a symbolic link', target: 'shared/c.tfvars' },
      staging: { reason: 'a symbolic link', target: 'prod' },
      top: { reason: 'a symbolic link', target: '.' },
      'live/up.tf': { reason: 'a symbolic link', target: null },
      abs: { reason: 'a symbolic link', target: null },
    });
  });

  it('says which repository the files are from', async () => {
    hub.push('main', { 'a.tf': '' });
    const f = forge();
    const { repository } = await f.readFiles(await f.headCommit());
    expect(repository).toEqual({ name: 'acme/infra', baseBranch: 'main' });
  });

  it('rejects content that does not match its hash', async () => {
    hub.push('main', { 'a.tf': 'instance_type = "m5.large"' });
    hub.onBefore('GET', /git\/blobs/, () => ({ status: 200, body: { encoding: 'base64', content: 'aW5z' } }));
    await expect(read()).rejects.toThrow(/a\.tf does not match its hash/);
  });

  it('walks subtrees when the listing is truncated and never enters .terraform', async () => {
    hub.push('main', {
      'a/b/one.tf': '1',
      'a/b/two.tf': '2',
      'a/c/three.tf': '3',
      'd/four.tf': '4',
      '.terraform/x/y/z.tf': 'no',
      'root.tf': '5',
    });
    hub.treeLimit = 4;
    expect(await read()).toEqual({
      'a/b/one.tf': '1',
      'a/b/two.tf': '2',
      'a/c/three.tf': '3',
      'd/four.tf': '4',
      'root.tf': '5',
    });
    const vendored = hub.trees.get(hub.commits.get(hub.refs.get('main')!)!.tree)!.find((e) => e.name === '.terraform')!;
    expect(hub.count('GET', new RegExp(vendored.sha))).toBe(0);
  });

  it('fails instead of returning part of a directory that cannot be listed', async () => {
    hub.push('main', { 'a.tf': '1', 'b.tf': '2', 'c.tf': '3' });
    hub.treeLimit = 2;
    await expect(read()).rejects.toThrow(/too large to list/);
  });

  it('enforces its limits before downloading anything', async () => {
    hub.push('main', { 'a.tf': '12345', 'b.tf': '12345' });
    await expect(read({ maxFiles: 1 })).rejects.toThrow(/2 Terraform files; the limit is 1/);
    await expect(read({ maxTotalBytes: 9 })).rejects.toThrow(/total 10 bytes; the limit is 9/);
    expect(hub.count('GET', /git\/blobs/)).toBe(0);
  });

  it('downloads each distinct blob once, and only new ones on the next read', async () => {
    hub.push('main', { 'a.tf': 'same', 'b.tf': 'same', 'c.tf': 'c' });
    const f = forge();
    await f.readFiles(await f.headCommit());
    expect(hub.count('GET', /git\/blobs/)).toBe(2);
    hub.push('main', { 'a.tf': 'same', 'b.tf': 'new', 'c.tf': 'c' });
    expect((await f.readFiles(await f.headCommit())).get('b.tf')).toBe('new');
    expect(hub.count('GET', /git\/blobs/)).toBe(3);
  });

  it('bounds concurrent downloads', async () => {
    hub.push('main', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i}.tf`, `${i}`])));
    let active = 0;
    let peak = 0;
    const octokit = createOctokit({ token: 'test-token' }, { baseUrl: hub.url });
    octokit.hook.wrap('request', async (request, options) => {
      peak = Math.max(peak, ++active);
      try {
        return await request(options);
      } finally {
        active--;
      }
    });
    const config = { owner: 'acme', repo: 'infra', baseBranch: 'main', rootDir: '.' };
    const f = new GitHubForge(octokit, config, { concurrency: 3 });
    expect((await f.readFiles(await f.headCommit())).size).toBe(12);
    expect(peak).toBe(3);
  });
});

describe('ensurePullRequest', () => {
  const BRANCH = 'terratrim/abc123';
  let base: string;
  let request: OpenPullRequest;

  beforeEach(() => {
    base = hub.push('main', {
      'live/main.tf': 'old\r\n',
      'live/other.tf': 'keep',
      'gen.tf': { mode: '100755', content: 'old' },
      'link.tf': { mode: '120000', content: 'gen.tf' },
    });
    request = {
      branch: BRANCH,
      baseCommit: base,
      title: 'Shrink web',
      body: 'Why',
      commitMessage: 'Shrink web',
      files: new Map([
        ['live/main.tf', '\uFEFFnew ü\r\n'],
        ['gen.tf', 'new'],
      ]),
    };
  });

  it('commits only the given files, keeps modes and bytes, and leaves authorship to GitHub', async () => {
    const pr = await forge().ensurePullRequest(request);
    expect(pr).toEqual({
      number: 1,
      url: 'https://github.test/acme/infra/pull/1',
      state: 'open',
      mergeCommit: null,
    });
    expect(hub.files(BRANCH)).toEqual({
      'live/main.tf': '100644 \uFEFFnew ü\r\n',
      'live/other.tf': '100644 keep',
      'gen.tf': '100755 new',
      'link.tf': '120000 gen.tf',
    });
    const commit = hub.seen.find((s) => s.method === 'POST' && s.path.endsWith('/git/commits'))!;
    expect(Object.keys(commit.body).sort()).toEqual(['message', 'parents', 'tree']);
    expect(commit.body['parents']).toEqual([base]);
    expect(hub.pulls[0]).toMatchObject({ title: 'Shrink web', body: 'Why', head: BRANCH, base: 'main' });
  });

  it('is idempotent and writes nothing the second time', async () => {
    await forge().ensurePullRequest(request);
    const writes = hub.count('POST', /./);
    expect((await forge().ensurePullRequest(request)).number).toBe(1);
    expect(hub.count('POST', /./)).toBe(writes);
  });

  it('returns a closed or merged pull request instead of opening another', async () => {
    hub.addPull({ head: BRANCH, state: 'closed' });
    expect((await forge().ensurePullRequest(request)).state).toBe('closed');
    hub.addPull({ head: BRANCH, state: 'closed', mergedAt: '2026-01-01T00:00:00Z', mergeCommit: 'f'.repeat(40) });
    hub.addPull({ head: BRANCH, state: 'closed' });
    expect(await forge().ensurePullRequest(request)).toMatchObject({
      number: 2,
      state: 'merged',
      mergeCommit: 'f'.repeat(40),
    });
    expect(hub.count('POST', /./)).toBe(0);
  });

  it('finds an open pull request behind a full page of closed ones', async () => {
    hub.addPull({ head: BRANCH });
    for (let i = 0; i < 100; i++) hub.addPull({ head: BRANCH, state: 'closed' });
    expect(await forge().ensurePullRequest(request)).toMatchObject({ number: 1, state: 'open' });
  });

  it('ignores a pull request from a fork with the same branch name', async () => {
    hub.addPull({ head: BRANCH, fork: true });
    expect((await forge().ensurePullRequest(request)).number).toBe(2);
  });

  it('resumes after a crash between creating the branch and the pull request', async () => {
    hub.onBefore('POST', /pulls$/, () => ({ status: 403, body: { message: 'crash' } }));
    await expect(forge().ensurePullRequest(request)).rejects.toThrow('crash');
    const head = hub.refs.get(BRANCH);
    expect((await forge().ensurePullRequest(request)).number).toBe(1);
    expect(hub.refs.get(BRANCH)).toBe(head);
    expect(hub.count('POST', /git\/commits$/)).toBe(1);
  });

  it('still resumes when the base branch moved in between', async () => {
    hub.onBefore('POST', /pulls$/, () => ({ status: 403 }));
    await expect(forge().ensurePullRequest(request)).rejects.toThrow();
    const files = {
      'live/main.tf': 'old\r\n',
      'live/other.tf': 'edited',
      'gen.tf': { mode: '100755', content: 'old' },
    };
    const moved = hub.push('main', files as Parameters<FakeGitHub['push']>[1]);
    expect((await forge().ensurePullRequest({ ...request, baseCommit: moved })).number).toBe(1);
  });

  describe('refuses a branch it did not make, and leaves it alone', () => {
    const ours = { 'live/main.tf': '\uFEFFnew ü\r\n', 'live/other.tf': 'keep' };
    const rest = {
      'gen.tf': { mode: '100755', content: 'new' },
      'link.tf': { mode: '120000', content: 'gen.tf' },
    } as const;

    it.each([
      ['different content', { ...ours, ...rest, 'live/main.tf': 'theirs' }, /different content/],
      ['an extra change', { ...ours, ...rest, 'live/other.tf': 'sneaky' }, /different content/],
      ['a changed mode', { ...ours, ...rest, 'gen.tf': 'new' }, /different content/],
    ])('%s', async (_name, files, message) => {
      const head = hub.commit(hub.tree(files), [base]);
      hub.refs.set(BRANCH, head);
      await expect(forge().ensurePullRequest(request)).rejects.toThrow(message);
      await expect(forge().ensurePullRequest(request)).rejects.toThrow(BranchUnusableError);
      expect(hub.refs.get(BRANCH)).toBe(head);
      expect(hub.pulls).toHaveLength(0);
    });

    it('our change on top of an unmerged commit', async () => {
      const stray = hub.commit(hub.tree({ ...rest, 'live/main.tf': 'x', 'gen.tf': 'y', 'live/other.tf': 'z' }), [base]);
      const head = hub.commit(hub.tree({ ...ours, ...rest, 'live/other.tf': 'z' }), [stray]);
      hub.refs.set(BRANCH, head);
      await expect(forge().ensurePullRequest(request)).rejects.toThrow(/has other commits/);
      expect(hub.refs.get(BRANCH)).toBe(head);
    });

    it('a branch from before the file existed', async () => {
      const old = hub.push('main', { 'live/other.tf': 'keep' });
      hub.refs.set(BRANCH, hub.commit(hub.tree({ 'live/other.tf': 'new' }), [old]));
      const baseCommit = hub.push('main', { 'live/other.tf': 'keep', 'live/new.tf': 'big' });
      const files = new Map([['live/new.tf', 'small']]);
      const answer = forge().ensurePullRequest({ ...request, baseCommit, files });
      await expect(answer).rejects.toThrow(BranchUnusableError);
    });

    it('a branch that was already merged without a pull request', async () => {
      hub.onBefore('POST', /pulls$/, () => ({ status: 403 }));
      await expect(forge().ensurePullRequest(request)).rejects.toThrow();
      hub.refs.set('main', hub.refs.get(BRANCH)!);
      await expect(forge().ensurePullRequest(request)).rejects.toThrow(BranchUnusableError);
      expect(hub.pulls).toHaveLength(0);
    });

    it('but only after making sure that no pull request is on its way', async () => {
      hub.refs.set(BRANCH, hub.commit(hub.tree({ ...ours, ...rest, 'live/main.tf': 'theirs' }), [base]));
      hub.addPull({ head: BRANCH });
      hub.onBefore('GET', /pulls$/, () => ({ status: 200, body: [] }), 3);
      expect((await forge().ensurePullRequest(request)).number).toBe(1);
      expect(sleeps).toEqual([1000, 2000]);
    });
  });

  it('gives one pull request to two processes racing on the same branch', async () => {
    const results = await Promise.all([forge().ensurePullRequest(request), forge().ensurePullRequest(request)]);
    expect(results.map((r) => r.number)).toEqual([1, 1]);
    expect(hub.pulls).toHaveLength(1);
  });

  it('handles another process winning the branch and then the pull request, with a lagging list', async () => {
    hub.onBefore('POST', /git\/refs$/, () => {
      const tree = hub.commits.get([...hub.commits.keys()].at(-1)!)!.tree;
      hub.refs.set(BRANCH, hub.commit(tree, [base], 'winner'));
      return undefined;
    });
    hub.onBefore('POST', /pulls$/, () => {
      hub.addPull({ head: BRANCH });
      hub.onBefore('GET', /pulls$/, () => ({ status: 200, body: [] }), 2);
      return undefined;
    });
    expect((await forge().ensurePullRequest(request)).number).toBe(1);
    expect(sleeps).toEqual([1000, 2000]);
    expect(hub.pulls).toHaveLength(1);
  });

  it.each([
    ['a 502', () => ({ status: 502 })],
    ['a dropped response', () => 'cut' as const],
  ])('recovers from %s after the branch or pull request was really created', async (_name, fault) => {
    hub.onAfter('POST', /git\/refs$/, fault);
    hub.onAfter('POST', /pulls$/, fault);
    expect((await forge().ensurePullRequest(request)).number).toBe(1);
    expect(hub.count('POST', /pulls$/)).toBe(1);
    expect(hub.count('POST', /git\/refs$/)).toBe(1);
  });

  it('does not repeat a failed pull request creation blindly', async () => {
    hub.onBefore('POST', /pulls$/, () => ({ status: 502 }));
    await expect(forge().ensurePullRequest(request)).rejects.toThrow(/create the pull request.*502/);
    expect(hub.count('POST', /pulls$/)).toBe(1);
  });

  it('repeats object uploads on 5xx, and any write that was rate limited', async () => {
    hub.onBefore('POST', /git\/blobs$/, () => ({ status: 500 }));
    hub.onBefore('POST', /pulls$/, () => ({ status: 429, headers: { 'retry-after': '7' } }));
    expect((await forge().ensurePullRequest(request)).number).toBe(1);
    expect(sleeps).toEqual([1000, 7000]);
  });

  it.each([
    ['a missing file', new Map([['live/nope.tf', 'x']]), /live\/nope\.tf is not a regular file/],
    ['a symlink', new Map([['link.tf', 'x']]), /link\.tf is not a regular file/],
    ['a directory', new Map([['live', 'x']]), /live is not a regular file/],
    ['a path below a file', new Map([['gen.tf/x.tf', 'x']]), /not a regular file/],
    ['unchanged content', new Map([['gen.tf', 'old']]), /would not change any file/],
    ['no files', new Map<string, string>(), /No files to change/],
    ['a lone surrogate', new Map([['gen.tf', '\ud800']]), /not valid Unicode/],
  ])('refuses %s before creating a branch', async (_name, files, message) => {
    await expect(forge().ensurePullRequest({ ...request, files })).rejects.toThrow(message);
    expect(hub.refs.has(BRANCH)).toBe(false);
  });

  it('explains a renamed repository rather than reading the redirected GET as success', async () => {
    hub.onBefore('POST', /pulls$/, () => ({ status: 301, headers: { location: `${hub.url}/repos/acme/infra/pulls` } }));
    await expect(forge().ensurePullRequest(request)).rejects.toThrow(/renamed or moved/);
  });
});

describe('findPullRequest', () => {
  const BRANCH = 'terratrim/abc';

  it('finds one in any state, also when the list is late', async () => {
    hub.addPull({ head: BRANCH }).state = 'closed';
    hub.onBefore('GET', /pulls$/, () => ({ status: 200, body: [] }), 2);
    expect(await forge().findPullRequest(BRANCH)).toMatchObject({ number: 1, state: 'closed' });
    expect(sleeps).toEqual([1000, 2000]);
  });

  it('says that there is none only after looking several times, and changes nothing', async () => {
    expect(await forge().findPullRequest(BRANCH)).toBeNull();
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(hub.count('POST', /./)).toBe(0);
  });
});

describe('getPullRequest', () => {
  it('reports the merge commit only once merged', async () => {
    const pull = hub.addPull({ head: 'x', mergeCommit: 'd'.repeat(40) });
    expect(await forge().getPullRequest(1)).toMatchObject({ state: 'open', mergeCommit: null });
    pull.state = 'closed';
    expect(await forge().getPullRequest(1)).toMatchObject({ state: 'closed', mergeCommit: null });
    pull.mergedAt = '2026-01-01T00:00:00Z';
    expect(await forge().getPullRequest(1)).toMatchObject({ state: 'merged', mergeCommit: 'd'.repeat(40) });
  });

  it('fails on an unknown number', async () => {
    await expect(forge().getPullRequest(9)).rejects.toMatchObject({ name: 'ForgeError', status: 404 });
  });
});

describe('retries', () => {
  const PATH = /git\/ref/;
  const reset = String(NOW / 1000 + 30);
  beforeEach(() => void hub.push('main', { 'a.tf': '' }));

  it.each([
    ['retry-after on 403', 403, { 'retry-after': '5' }, 'nope', 5_000],
    ['retry-after as a date', 429, { 'retry-after': new Date(NOW + 9_000).toUTCString() }, 'nope', 9_000],
    ['the primary limit reset', 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, 'nope', 31_000],
    ['a secondary limit without headers', 403, {}, 'You have exceeded a secondary rate limit.', 60_000],
    ['retry-after on 503', 503, { 'retry-after': '3' }, 'down', 3_000],
    ['a plain 502', 502, {}, 'down', 1_000],
  ])('waits for %s', async (_name, status, headers, message, wait) => {
    hub.onBefore('GET', PATH, () => ({ status, headers: headers as Record<string, string>, body: { message } }));
    await forge().headCommit();
    expect(sleeps).toEqual([wait]);
  });

  it('retries a response that was cut short', async () => {
    hub.onBefore('GET', PATH, () => 'cut');
    expect(await forge().headCommit()).toBe(hub.refs.get('main'));
  });

  it('gives up after four attempts', async () => {
    hub.onBefore('GET', PATH, () => ({ status: 503 }), 99);
    await expect(forge().headCommit()).rejects.toThrow(/HTTP 503/);
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });

  it('reports a long wait instead of blocking', async () => {
    const late = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 3000) };
    hub.onBefore('GET', PATH, () => ({ status: 403, headers: late }));
    await expect(forge().headCommit()).rejects.toThrow(/wait 3001s/);
    expect(sleeps).toEqual([]);
  });

  it('does not retry a permission error', async () => {
    const headers = { 'x-ratelimit-remaining': '4999' };
    hub.onBefore('GET', PATH, () => ({ status: 403, headers, body: { message: 'Resource not accessible' } }));
    await expect(forge().headCommit()).rejects.toThrow(/Resource not accessible/);
    expect(hub.seen).toHaveLength(1);
  });

  it('fails cleanly when the server is unreachable', async () => {
    await hub.stop();
    await expect(forge().headCommit()).rejects.toMatchObject({ name: 'ForgeError', status: null });
    await hub.start();
  });
});
