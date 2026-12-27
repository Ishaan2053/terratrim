import { mkdtempSync, rmSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SchedulerRegistry } from '@nestjs/schedule';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { serve } from '../../src/app/serve.js';
import { loadServiceSettings } from '../../src/configuration/config.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { loadShop, SHOP_DIR, SimWorld } from '../../src/sim/world.js';
import { FakeAws } from '../support/fake-aws.js';
import { FakeGitHub } from '../support/fake-github.js';
import { Receiver } from '../support/receiver.js';

const shop = await loadShop();
const boot = (variables: Record<string, string>) => serve(loadServiceSettings(variables, dir), dir);
const hub = new FakeGitHub();
let aws: FakeAws;
let dir: string;
let log = '';
let env: Record<string, string>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'terratrim-serve-'));
  const world = new SimWorld(shop);
  world.clock.advance(Date.now() - world.clock.now());
  aws = new FakeAws(world, {});
  await hub.start();
  hub.push('main', Object.fromEntries(shop.files));
  env = {
    GITHUB_TOKEN: 'test-token',
    TERRATRIM_GITHUB_URL: hub.url,
    TERRATRIM_REPO: 'acme/infra',
    TERRATRIM_STATE: join(SHOP_DIR, 'terraform.tfstate'),
    TERRATRIM_DATABASE: join(dir, 'changes.db'),
    TERRATRIM_PORT: '0',
    TERRATRIM_MAX_OPEN_PRS: '3',
  };
  vi.stubEnv('AWS_ENDPOINT_URL', await aws.listen());
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-secret');
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    log += String(text);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    log += String(text);
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  aws.close();
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
});

const settled = (app: NestExpressApplication) =>
  vi.waitFor(
    async () => {
      const url = await app.getUrl();
      expect((await fetch(`${url}/readyz`)).status).toBe(200);
      expect(await (await fetch(`${url}/metrics`)).text()).toContain('{job="advance",result="success"} 1');
    },
    { timeout: 20_000, interval: 100 },
  );

it('goes from real GitHub and AWS requests to pull requests, and repeats none after a restart', {
  timeout: 60_000,
}, async () => {
  let app = await boot(env);
  await settled(app);
  expect(hub.pulls).toEqual([]);
  expect(log).toContain('Dry run');
  // The very first scan starts while the application does, and its events must not be lost.
  expect(log.match(/new -> proposed/g)).toHaveLength(4);
  await app.close();

  // The findings of the dry run are still in the database, and turning it off opens them, up to the limit.
  app = await boot({ ...env, TERRATRIM_DRY_RUN: 'false' });
  await settled(app);
  expect(hub.pulls.map(({ title }) => title)).toEqual([
    'Resize aws_db_instance.orders to db.r6g.large (saves about $327.77/month)',
    'Resize aws_instance.api to c6i.2xlarge (saves about $248.20/month)',
    'Resize module.service["checkout"].aws_instance.this and 1 more to m6i.large (saves about $140.16/month)',
  ]);
  const before = hub.files('main');
  const branch = hub.files(hub.pulls[1]!.head);
  expect(Object.keys(branch).filter((path) => branch[path] !== before[path])).toEqual(['locals.tf']);
  expect(branch['locals.tf']).toBe(before['locals.tf']!.replace('c6i.4xlarge', 'c6i.2xlarge'));
  await app.close();

  app = await boot({ ...env, TERRATRIM_DRY_RUN: 'false' });
  await settled(app);
  await app.close();
  expect(hub.pulls).toHaveLength(3);
  expect(log).not.toMatch(/test-token|aws-secret|not-a-real-password/);
  expect(log).not.toMatch(/ERROR/);
});

it('notifies a webhook of what it opened, but of nothing in a dry run, and keeps the URL out of the log', {
  timeout: 60_000,
}, async () => {
  const receiver = new Receiver();
  const webhook = { TERRATRIM_WEBHOOK_URL: `${await receiver.start()}/webhook-secret` };
  try {
    for (const [dryRun, total] of [
      ['true', 0],
      ['false', 3],
      ['false', 3],
    ] as const) {
      const app = await boot({ ...env, ...webhook, TERRATRIM_DRY_RUN: dryRun });
      await settled(app);
      await vi.waitFor(() => expect(receiver.received).toHaveLength(total), { timeout: 10_000 });
      await app.close();
    }
  } finally {
    await receiver.stop();
  }
  for (const { path } of receiver.received) expect(path).toBe('/webhook-secret');
  expect(new Set(receiver.received.map(({ headers }) => headers['webhook-id'])).size).toBe(3);
  expect(log).not.toContain('webhook-secret');
});

it('warns when it can be reached from elsewhere', async () => {
  const app = await boot({ ...env, TERRATRIM_HOST: '0.0.0.0' });
  await settled(app);
  await app.close();
  expect(log).toContain('There is no login');
});

it('stops its jobs and closes the database when the port is taken', async () => {
  const other = createServer();
  await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
  const { port } = other.address() as AddressInfo;
  const intervals = vi.spyOn(SchedulerRegistry.prototype, 'addInterval');
  const close = vi.spyOn(SqliteChangeStore.prototype, 'close');
  try {
    await expect(boot({ ...env, TERRATRIM_PORT: String(port) })).rejects.toThrow('EADDRINUSE');
  } finally {
    other.close();
  }
  expect(intervals).toHaveBeenCalledTimes(2);
  for (const registry of intervals.mock.contexts as SchedulerRegistry[]) expect(registry.getIntervals()).toEqual([]);
  expect(close).toHaveBeenCalled();
});
