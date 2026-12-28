import { describe, expect, it, type TestContext } from 'vitest';
import { BranchUnusableError, type OpenPullRequest } from '../../src/core/ports.js';
import { DAY_MS } from '../../src/core/time.js';
import { GitHubForge } from '../../src/github/forge.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { loadShop } from '../../src/sim/world.js';
import { Surroundings } from '../e2e/service.js';
import { LiveGitHub, type MergeMethod } from './github.js';

/**
 * Opens and merges real pull requests on GitHub.com, in a private repository that is there for nothing else. AWS stays
 * fake. CONTRIBUTING.md says how to run it.
 */
const { LIVE_GITHUB_REPO: slug = '', GITHUB_TOKEN: token = '' } = process.env;
const TIMEOUT = 300_000;
const ORDERS = 'aws_db_instance.orders';

async function live({ onTestFinished }: TestContext): Promise<LiveGitHub> {
  if (!token) throw new Error('LIVE_GITHUB_REPO is set, but GITHUB_TOKEN is not');
  const github = new LiveGitHub(slug, token);
  onTestFinished(() => github.close());
  return github.open((await loadShop()).files);
}

describe.skipIf(!slug)('GitHub.com', () => {
  const runs: { method: MergeMethod; killed: 'before' | 'after' | null }[] = [
    { method: 'merge', killed: null },
    { method: 'squash', killed: 'before' },
    { method: 'rebase', killed: 'after' },
  ];
  it.for(runs)(
    'takes `serve` from a finding to the merged revert, by $method, killed $killed opening a pull request',
    { timeout: TIMEOUT },
    async ({ method, killed }, context) => {
      const github = await live(context);
      const around = new Surroundings();
      context.onTestFinished(() => around.close());
      await around.open();
      const settings = {
        GITHUB_TOKEN: github.token,
        TERRATRIM_REPO: github.slug,
        TERRATRIM_BASE_BRANCH: github.base,
        TERRATRIM_ADVANCE_INTERVAL_MINUTES: '100',
      };
      const direct = { ...settings, TERRATRIM_GITHUB_URL: 'https://api.github.com' };
      const killOnce = async () => {
        if (!killed) return;
        const held = github.holdNextPullRequest(killed);
        const service = around.start({ ...settings, TERRATRIM_GITHUB_URL: github.proxyUrl });
        await Promise.race([
          held,
          service.exited.then(() => {
            throw new Error(service.log);
          }),
        ]);
        await around.kill(service);
      };
      // The deploy pipeline of the simulated account applies what is really in the branch.
      const deploy = async () => {
        around.hub.push('main', await github.files());
        await around.apply();
      };
      const original = await github.files();

      await killOnce();
      let service = around.start(direct);
      await service.reaches('pr_open');
      const [opened, ...others] = await github.pulls();
      expect(others).toEqual([]);
      const { data: files } = await github.octokit.rest.pulls.listFiles({ ...github.at, pull_number: opened!.number });
      expect(files).toMatchObject([{ status: 'modified', additions: 1, deletions: 1 }]);
      expect(opened!.body).toContain(ORDERS);

      await github.merge(opened!.number, method);
      await service.reaches('merged');
      await deploy();
      expect(await github.files()).not.toEqual(original);
      await service.reaches('watching');
      await around.kill(service);

      around.world.account.grow(around.world.resource(ORDERS).id, 3);
      around.world.clock.advance(DAY_MS);
      await killOnce();
      service = around.start(direct);
      await service.reaches('revert_open');
      const pulls = await github.pulls();
      expect(pulls).toHaveLength(2);
      await github.merge(pulls[1]!.number, method);
      await deploy();
      await service.reaches('reverted');
      await around.kill(service);

      expect(await github.files()).toEqual(original);
      const store = new SqliteChangeStore(around.database);
      try {
        const [change, ...more] = store.list();
        expect(more).toEqual([]);
        expect(pulls.map(({ head }) => head.ref)).toEqual([
          `terratrim/${change!.id}`,
          `terratrim/${change!.id}-revert`,
        ]);
        expect(store.events(change!.id).map(({ to }) => to)).toEqual([
          'proposed',
          'pr_open',
          'merged',
          'watching',
          'regressed',
          'revert_open',
          'reverted',
        ]);
      } finally {
        store.close();
      }
      for (const { log } of around.services) expect(log).not.toMatch(/ERROR|WARN/);
    },
  );

  it('answers the way the forge expects when a branch or a pull request exists already', {
    timeout: TIMEOUT,
  }, async (context) => {
    const github = await live(context);
    const forge = new GitHubForge(github.octokit, { ...github.at, baseBranch: github.base });
    const baseCommit = await forge.headCommit();
    const [path = '', before = ''] =
      [...(await forge.readFiles(baseCommit))].find(([name]) => name === 'main.tf') ?? [];
    const request = (name: string, content = `${before}# größer 🚀\r\n`): OpenPullRequest => ({
      branch: `terratrim/${github.base}-${name}`,
      baseCommit,
      title: `Test ${name}`,
      body: 'Opened by the live test.',
      commitMessage: `Test ${name}`,
      files: new Map([[path, content]]),
    });

    // Two processes at once: one of them is told that the branch or the pull request exists.
    const twice = request('twice');
    const [first, second] = await Promise.all([forge.ensurePullRequest(twice), forge.ensurePullRequest(twice)]);
    expect(second).toEqual(first);
    expect((await github.files(twice.branch))[path]).toBe(twice.files.get(path));

    // Somebody closes it. It is found again, and no other is opened.
    await github.octokit.rest.pulls.update({ ...github.at, pull_number: first.number, state: 'closed' });
    expect(await forge.ensurePullRequest(twice)).toEqual({ ...first, state: 'closed' });
    expect(await github.pulls()).toHaveLength(1);

    await expect(forge.ensurePullRequest(request('same', before))).rejects.toThrow(BranchUnusableError);
    const taken = request('taken');
    await github.createBranch(taken.branch, baseCommit);
    context.onTestFinished(async () => {
      await github.octokit.rest.git.deleteRef({ ...github.at, ref: `heads/${taken.branch}` });
    });
    await expect(forge.ensurePullRequest(taken)).rejects.toThrow(BranchUnusableError);
    expect(await forge.findPullRequest(taken.branch)).toBeNull();
  });
});
