import 'reflect-metadata';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app/app.module.js';
import { type AppConfig, loadConfig } from '../../src/app/config.js';
import { ChangeEngine } from '../../src/change/engine.js';
import { SqliteChangeStore } from '../../src/change/store.js';
import { CHANGE_STORE, CLOCK, CLOUD, type Cloud, FORGE, STATE_SOURCE } from '../../src/core/ports.js';
import { loadShop, SimWorld } from '../../src/sim/world.js';

const shop = await loadShop();
let world: SimWorld;
let store: SqliteChangeStore;
let app: INestApplication | undefined;
beforeEach(() => {
  world = new SimWorld(shop);
  store = new SqliteChangeStore(':memory:');
});
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const config = (overrides: Record<string, unknown> = {}): AppConfig =>
  loadConfig({}, import.meta.dirname, {
    repo: 'acme/infra',
    state: ['unused'],
    dryRun: false,
    maxOpenPrs: 5,
    periodSeconds: 3600,
    ...overrides,
  });

/** The real application, with the simulated account behind the ports. */
async function start(
  options: { cloud?: Cloud; config?: Record<string, unknown>; engine?: Partial<ChangeEngine> } = {},
) {
  let builder = Test.createTestingModule({
    imports: [AppModule.forRoot(config(options.config), { token: 'ghp_SECRET' })],
  })
    .overrideProvider(CHANGE_STORE)
    .useValue(store)
    .overrideProvider(CLOCK)
    .useValue(world.clock)
    .overrideProvider(CLOUD)
    .useValue(options.cloud ?? world.account.cloud)
    .overrideProvider(FORGE)
    .useValue(world.repo.forge)
    .overrideProvider(STATE_SOURCE)
    .useValue(world.terraform.stateSource);
  if (options.engine) builder = builder.overrideProvider(ChangeEngine).useValue(options.engine);
  app = (await builder.compile()).createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
}
interface Body {
  changes: { id: string }[];
  unreadable: string[];
  refusals: unknown[];
  events: { to: string }[];
  trail: unknown[];
}
const json = async (response: Response) => (await response.json()) as Body;
type Get = Awaited<ReturnType<typeof start>>;

const untilReady = (get: Get) => vi.waitFor(async () => expect((await get('/readyz')).status).toBe(200));
const untilOpened = (get: Get) =>
  vi.waitFor(async () => expect((await json(await get('/changes?state=pr_open'))).changes).toHaveLength(4));

describe('the running application', () => {
  it('scans and opens pull requests on start, and shows them', async () => {
    const get = await start();
    await untilOpened(get);
    const { changes, unreadable } = await json(await get('/changes'));
    expect(unreadable).toEqual([]);
    expect(changes[1]).toMatchObject({
      state: 'pr_open',
      monthlySavingUsd: 248.2,
      resources: [{ address: 'aws_instance.api', changes: [{ from: 'c6i.4xlarge', to: 'c6i.2xlarge' }] }],
      pullRequest: { number: 2, url: 'https://github.com/acme/infra/pull/2' },
      revertPullRequest: null,
    });
    const detail = await json(await get(`/changes/${changes[1]!.id}`));
    expect(detail.events.map((event) => event.to)).toEqual(['proposed', 'pr_open']);
    expect(detail.trail.at(-1)).toMatchObject({ file: 'locals.tf', line: 3 });
    expect((await json(await get('/refusals'))).refusals).toHaveLength(5);
  });

  it('exposes neither credentials nor attributes from the state', async () => {
    const get = await start();
    await untilOpened(get);
    const { changes } = await json(await get('/changes'));
    const paths = ['/', '/metrics', '/changes', '/refusals', ...changes.map((c) => `/changes/${c.id}`)];
    for (const path of paths) {
      const text = await (await get(path)).text();
      expect(text, path).not.toMatch(/SECRET|not-a-real-password|123456789012|ami-0feed/);
    }
  });

  it('rejects unknown states, ids, paths and methods', async () => {
    const get = await start();
    expect((await get('/changes?state=nope')).status).toBe(400);
    expect((await get('/changes?state=closed&state=merged')).status).toBe(400);
    expect((await get('/changes/nope')).status).toBe(404);
    expect((await get('/nope')).status).toBe(404);
    expect((await get('/changes', { method: 'POST' })).status).toBe(404);
  });

  it('is a dry run by default', async () => {
    expect(loadConfig({}, import.meta.dirname).dryRun).toBe(true);
    const get = await start({ config: { dryRun: true } });
    await untilReady(get);
    await vi.waitFor(async () =>
      expect(await (await get('/metrics')).text()).toContain('job="advance",result="success"} 1'),
    );
    expect(world.repo.pulls).toEqual([]);
    expect(await (await get('/')).text()).toContain('Dry run');
  });
});

describe('health', () => {
  it('is alive but not ready while the scan fails, without saying why to strangers', async () => {
    const get = await start({
      engine: { scan: () => Promise.reject(new Error('AccessDenied for arn:secret')), advance: async () => {} },
    });
    await vi.waitFor(async () => expect(await (await get('/readyz')).text()).toContain('latest scan failed'));
    const ready = await get('/readyz');
    expect(ready.status).toBe(503);
    expect(await ready.text()).not.toContain('AccessDenied');
    expect((await get('/healthz')).status).toBe(200);
    expect(await (await get('/metrics')).text()).toContain('terratrim_job_runs_total{job="scan",result="failure"} 1\n');
  });

  it('is not ready before the first scan has finished', async () => {
    const get = await start({ engine: { scan: () => new Promise(() => {}), advance: async () => {} } });
    const ready = await get('/readyz');
    expect(ready.status).toBe(503);
    expect(await ready.text()).toContain('has not finished');
    // Closing would otherwise wait the full grace period for a scan that never ends.
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const closing = app!.close();
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await closing;
    app = undefined;
  });
});

describe('/metrics', () => {
  it('is valid Prometheus text with one series per state', async () => {
    const get = await start();
    await untilOpened(get);
    const response = await get('/metrics');
    expect(response.headers.get('content-type')).toContain('version=0.0.4');
    const text = await response.text();
    expect(text).toContain('terratrim_changes{state="pr_open"} 4\n');
    expect(text).toContain('terratrim_changes{state="verified"} 0\n');
    expect(text).toContain('terratrim_monthly_saving_usd{state="pr_open"} 756.13\n');
    expect(text).toContain('terratrim_refusals{code="burstable"} 1\n');
    for (const line of text.split('\n')) {
      expect(line).toMatch(
        /^$|^# (HELP|TYPE) [a-z_]+ .+$|^[a-z_]+(\{([a-z_]+="[^"\\\n]*",?)+\})? -?[\d.]+(e[+-]?\d+)?$/,
      );
    }
  });
});

describe('the status page', () => {
  it('escapes everything it shows and allows no script', async () => {
    const evil = `</td><script>alert('x')</script>"&`;
    store.insert({
      id: 'abc',
      state: 'proposed',
      createdAt: 1,
      updatedAt: 1,
      baseCommit: 'c',
      recommendations: [
        {
          resource: {
            address: `aws_instance.web["${evil}"]`,
            modulePath: [],
            type: 'aws_instance',
            name: 'web',
            kind: 'ec2',
            id: 'i-1',
            region: 'us-east-1',
            attributes: {},
          },
          changes: [{ attribute: 'instance_type', from: evil, to: evil }],
          monthlySavingUsd: 10,
          evidence: [],
          caveats: [],
          guards: [],
        },
      ],
      plan: { edits: [], trail: [], affected: ['x'] },
      prNumber: null,
      mergeCommit: null,
      deployedAt: null,
      revertPrNumber: null,
      reason: evil,
    });
    const get = await start({
      engine: {
        scan: async () => store.saveRefusals([{ address: evil, code: 'drift', detail: evil }], 1),
        advance: async () => {},
      },
    });
    await untilReady(get);
    const response = await get('/');
    const html = await response.text();
    expect(html).not.toContain('<script');
    expect(html.match(/&lt;script&gt;alert\(&#39;x&#39;\)/g)).toHaveLength(6);

    const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    const policy = response.headers.get('content-security-policy')!;
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain(`'sha256-${createHash('sha256').update(style).digest('base64')}'`);
  });
});

describe('the jobs', () => {
  it('never overlap, and a scan that comes due meanwhile is delayed, not lost', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const log: string[] = [];
    const releases: (() => void)[] = [];
    const job = (name: string) => () =>
      new Promise<void>((done) => {
        log.push(`${name} starts`);
        releases.push(() => {
          log.push(`${name} ends`);
          done();
        });
      });
    const release = async (starts: number) => {
      releases.shift()!();
      await vi.waitFor(() => expect(log.filter((line) => line.endsWith('starts'))).toHaveLength(starts));
    };
    try {
      await start({
        config: { scanIntervalMinutes: 10, advanceIntervalMinutes: 5 },
        engine: { scan: job('scan'), advance: job('advance') },
      });
      expect(log).toEqual(['scan starts']);
      await release(2);
      // Both come due, several times, while one is still running.
      vi.advanceTimersByTime(25 * 60_000);
      expect(log).toEqual(['scan starts', 'scan ends', 'advance starts']);
      await release(3);
      await release(4);
      expect(log.slice(3)).toEqual(['advance ends', 'scan starts', 'scan ends', 'advance starts']);
      releases.shift()!();
    } finally {
      vi.useRealTimers();
    }
  });

  it('finish what they are doing on shutdown, start nothing new, and then the database closes', async () => {
    let finish = () => {};
    let advances = 0;
    let openAtTheEnd = false;
    await start({
      engine: {
        scan: async () => {
          await new Promise<void>((done) => {
            finish = done;
          });
          openAtTheEnd = store.ids([]).length === 0;
        },
        advance: async () => {
          advances++;
        },
      },
    });
    const closing = app!.close();
    setTimeout(finish, 50);
    await closing;
    app = undefined;
    expect(openAtTheEnd).toBe(true);
    expect(advances).toBe(0);
    expect(() => store.ids([])).toThrow(/not open/);
  });
});
