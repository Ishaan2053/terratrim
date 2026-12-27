import { generateKeyPairSync, verify } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createOctokit, type GitHubCredentials } from '../../src/github/auth.js';
import { GitHubForge } from '../../src/github/forge.js';
import { FakeGitHub } from '../support/fake-github.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const config = { owner: 'acme', repo: 'infra', baseBranch: 'main', rootDir: '.' };
let hub: FakeGitHub;

beforeEach(async () => {
  hub = new FakeGitHub();
  await hub.start();
  hub.push('main', { 'a.tf': 'x' });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await hub.stop();
});

it('signs in as an App installation on the configured server and reuses its token', async () => {
  const octokit = createOctokit({ appId: 7, privateKey: pem, installationId: '42' }, { baseUrl: `${hub.url}/` });
  const forge = new GitHubForge(octokit, config);
  expect((await forge.readFiles(await forge.headCommit())).size).toBe(1);

  const exchange = hub.seen.filter((s) => s.path === '/app/installations/42/access_tokens');
  expect(exchange).toHaveLength(1);
  const [head, payload, signature] = exchange[0]!.headers.authorization!.split(' ')[1]!.split('.');
  expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toMatchObject({ iss: 7 });
  const signed = Buffer.from(`${head}.${payload}`);
  expect(verify('sha256', signed, publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
  expect(hub.seen.at(-1)!.headers.authorization).toBe('token ghs_installation42');
});

it('sends a token without its surrounding whitespace', async () => {
  const octokit = createOctokit({ token: ' test-token\n' }, { baseUrl: hub.url });
  await expect(new GitHubForge(octokit, config).headCommit()).resolves.toMatch(/^[0-9a-f]{40}$/);
});

it.each<[string, GitHubCredentials]>([
  ['an empty token', { token: ' ' }],
  ['a token with a line break', { token: 'ghp_secret\nvalue' }],
  ['a bad installation id', { appId: 1, privateKey: 'ghp_secret', installationId: 'abc' }],
  ['an empty key', { appId: 1, privateKey: '', installationId: 1 }],
])('rejects %s without repeating the secret', (_name, credentials) => {
  let message = '';
  try {
    createOctokit(credentials);
  } catch (error) {
    message = String(error);
  }
  expect(message).toMatch(/GitHub/);
  expect(message).not.toContain('ghp_secret');
});

it('keeps the token out of errors and prints nothing', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}),
  );
  const octokit = createOctokit({ token: 'ghp_wrongsecret' }, { baseUrl: hub.url });
  const error = await new GitHubForge(octokit, config).headCommit().catch((e: unknown) => e);
  expect(error).toMatchObject({ status: 401 });
  expect(inspect(error, { depth: 10, showHidden: true })).not.toContain('ghp_wrongsecret');
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

it('gives up on a server that never answers', async () => {
  const stalled = createOctokit({ token: 'test-token' }, { baseUrl: hub.url, timeoutMs: 50 });
  vi.spyOn(hub as unknown as { serve: () => Promise<void> }, 'serve').mockResolvedValue();
  const forge = new GitHubForge(stalled, config, { sleep: async () => {} });
  await expect(forge.headCommit()).rejects.toMatchObject({ name: 'ForgeError', status: null });
  expect(hub.seen).toHaveLength(0);
});
