import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, vi } from 'vitest';
import { LEASE_MS } from '../../src/changes/workflow-lease.js';
import type { ChangeState } from '../../src/core/lifecycle.js';
import { loadShop, SimWorld } from '../../src/sim/world.js';
import { FakeAws } from '../support/fake-aws.js';
import { FakeGitHub } from '../support/fake-github.js';
import { type Received, Receiver } from '../support/receiver.js';

const MAIN = fileURLToPath(new URL('../../dist/main.js', import.meta.url));
/**
 * Node loads this before the program, which therefore needs no way to be told the time. The clock starts where the test
 * wants it, and a minute between two runs of a job takes a fifth of a second.
 */
const CLOCK = `
  const now = Date.now;
  const every = setInterval;
  const shift = Number(process.env.CLOCK_SHIFT_MS);
  Date.now = () => now() + shift;
  globalThis.setInterval = (run, ms, ...rest) => every(run, ms < 60_000 ? ms : ms / 300, ...rest);`;
/** More than the lease itself, because the clock of a process runs on while the one here stands still. */
export const LEASE_EXPIRED_MS = 2 * LEASE_MS;
const PATIENCE = { timeout: 30_000, interval: 25 };

const shop = await loadShop();

/** One `terratrim serve`, as its own process. */
export class Service {
  log = '';
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(private readonly child: ChildProcess) {
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding('utf8').on('data', (text: string) => {
        this.log += text;
      });
    }
    this.exited = once(child, 'close').then(([code, signal]) => ({ code, signal }));
  }

  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  async stop(signal: 'SIGKILL' | 'SIGTERM') {
    this.child.kill(signal);
    return this.exited;
  }

  async get(path: string): Promise<string> {
    const url = / Listening on (http:\S+)/.exec(this.log)?.[1];
    if (!url) throw new Error('It does not listen yet');
    return (await fetch(url + path)).text();
  }

  /** Every process scans, advances and notifies once when it starts, in this order. */
  async worked(): Promise<void> {
    await this.shows(...['scan', 'advance', 'notify'].map((job) => `_runs_total{job="${job}",result="success"} [1-9]`));
  }

  /** The change is in this state, and the webhook knows of everything that it should. */
  async reaches(state: ChangeState): Promise<void> {
    await this.shows(`_changes{state="${state}"} 1`, '_notifications_pending 0');
  }

  private async shows(...metrics: string[]): Promise<void> {
    await this.until(async () => {
      const text = await this.get('/metrics');
      for (const metric of metrics) expect(text).toMatch(new RegExp(`${metric}\\n`.replaceAll(/[{}]/g, '\\$&')));
    });
  }

  async until(check: () => unknown): Promise<void> {
    try {
      await vi.waitFor(async () => {
        await check();
      }, PATIENCE);
    } catch (error) {
      throw new Error(`${this.running ? 'Still running' : 'Exited'}. Its log:\n${this.log}`, { cause: error });
    }
  }
}

/** What outlives a process: the database file, GitHub, AWS, the webhook, the people, and the time. */
export class Surroundings {
  readonly world = new SimWorld(shop);
  readonly hub = new FakeGitHub();
  readonly receiver = new Receiver();
  readonly services: Service[] = [];
  private readonly dir = mkdtempSync(join(tmpdir(), 'terratrim-e2e-'));
  readonly database = join(this.dir, 'changes.db');
  private readonly state = join(this.dir, 'terraform.tfstate');
  private readonly aws = new FakeAws(this.world, {});
  private env: NodeJS.ProcessEnv = {};

  async open(): Promise<this> {
    await this.hub.start();
    this.hub.push('main', Object.fromEntries(shop.files));
    await this.apply();
    // Nothing is inherited, so that no real credential can reach the process.
    this.env = {
      SystemRoot: process.env['SystemRoot'],
      NO_COLOR: '1',
      AWS_ENDPOINT_URL: await this.aws.listen(),
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      AWS_CONFIG_FILE: join(this.dir, 'none'),
      AWS_SHARED_CREDENTIALS_FILE: join(this.dir, 'none'),
      GITHUB_TOKEN: 'test-token',
      TERRATRIM_GITHUB_URL: this.hub.url,
      TERRATRIM_REPO: 'acme/infra',
      TERRATRIM_STATE: this.state,
      TERRATRIM_DATABASE: this.database,
      TERRATRIM_PORT: '0',
      // Once at the start and then, for the tests, never.
      TERRATRIM_ADVANCE_INTERVAL_MINUTES: '10000',
      TERRATRIM_DRY_RUN: 'false',
      TERRATRIM_PERIOD_SECONDS: '3600',
      // Only the database in the example saves as much, so there is one change to follow.
      TERRATRIM_MIN_MONTHLY_SAVING_USD: '300',
      TERRATRIM_WEBHOOK_URL: await this.receiver.start(),
    };
    return this;
  }

  async close(): Promise<void> {
    await Promise.all(this.services.filter(({ running }) => running).map((service) => service.stop('SIGKILL')));
    this.aws.close();
    await Promise.all([this.hub.stop(), this.receiver.stop()]);
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 });
  }

  start(settings: Record<string, string> = {}): Service {
    const env = { ...this.env, ...settings, CLOCK_SHIFT_MS: String(this.world.clock.now() - Date.now()) };
    const args = ['--import', `data:text/javascript,${encodeURIComponent(CLOCK)}`, MAIN, 'serve'];
    const service = new Service(spawn(process.execPath, args, { cwd: this.dir, env }));
    this.services.push(service);
    return service;
  }

  /** Also lets the lease expire that the process may leave behind. */
  async kill(service: Service): Promise<void> {
    await service.stop('SIGKILL');
    this.world.clock.advance(LEASE_EXPIRED_MS);
  }

  /** Starts a process, and kills it while it waits for an answer. */
  async killedDuring({ held }: Hold): Promise<void> {
    const service = this.start();
    await service.until(() => expect(held()).toBe(true));
    await this.kill(service);
  }

  /** GitHub does not answer the next such request until it is released. `before`: nor has it taken effect until then. */
  hold(side: 'before' | 'after', method: string, path: RegExp): Hold {
    let held = false;
    let release = () => {};
    const released = new Promise<undefined>((done) => {
      release = () => done(undefined);
    });
    const wait = () => {
      held = true;
      return released;
    };
    if (side === 'before') this.hub.onBefore(method, path, wait);
    else this.hub.onAfter(method, path, wait);
    return { held: () => held, release };
  }

  /** The receiver has the next notification, but the process does not get to know. */
  holdNotification(): Hold {
    let held = false;
    this.receiver.answers.push(() => {
      held = true;
    });
    return { held: () => held, release: () => {} };
  }

  /** The user's own pipeline deploys what is in the base branch. */
  async apply(): Promise<void> {
    const files = Object.entries(this.hub.files('main')).map(([path, entry]) => [path, entry.replace(/^\d+ /, '')]);
    this.world.repo.push(Object.fromEntries(files));
    this.world.terraform.apply();
    writeFileSync(this.state, JSON.stringify((await this.world.terraform.stateSource.load())[0]));
  }
}

interface Hold {
  held(): boolean;
  release(): void;
}

export const messageIn = ({ body, headers }: Received) => ({
  id: headers['webhook-id'],
  body,
  type: String(JSON.parse(body).type),
});
