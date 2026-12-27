import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app/app.module.js';
import { ChangeWorkflow } from '../../src/changes/change-workflow.js';
import type { RunSummary } from '../../src/changes/run-summary.js';
import { ScanService } from '../../src/changes/scan.service.js';
import { loadConfig, type ServiceConfig, type WebhookSettings } from '../../src/configuration/config.js';
import { CHANGE_STORE, CLOCK, CLOUD, type Cloud, FORGE, STATE_SOURCE } from '../../src/core/ports.js';
import { configureHttp, HTTP_OPTIONS } from '../../src/http/configure-http.js';
import type { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import type { SimWorld } from '../../src/sim/world.js';

/** A job that returns nothing had nothing to do. */
// biome-ignore lint/suspicious/noConfusingVoidType: most tests script jobs with functions that return nothing
type Work = () => Promise<RunSummary | null | void>;
const summarised = (work: Work) => async () => {
  const summary = await work();
  return typeof summary === 'object' ? summary : { checked: 0, failed: 0 };
};

export interface HttpAppOptions {
  world: SimWorld;
  store: SqliteChangeStore;
  cloud?: Cloud;
  config?: Record<string, unknown>;
  apiToken?: string;
  webhook?: WebhookSettings;
  jobs?: { scan: Work; advance: Work };
}

/** For tests in which the workflow has nothing to say. */
export const IDLE = { scan: async () => {}, advance: async () => {} };

const config = (overrides: Record<string, unknown> = {}): ServiceConfig => ({
  ...loadConfig({}, import.meta.dirname, {
    state: ['unused'],
    dryRun: false,
    maxOpenPrs: 5,
    periodSeconds: 3600,
    ...overrides,
  }),
  repo: { owner: 'acme', name: 'infra' },
});

/** The real application, with the simulated account behind the ports. */
export async function startHttpApp({ world, store, ...options }: HttpAppOptions) {
  const settings = {
    config: config(options.config),
    credentials: { token: 'ghp_SECRET' },
    apiToken: options.apiToken ?? null,
    webhook: options.webhook ?? null,
  };
  let builder = Test.createTestingModule({ imports: [AppModule.forRoot(settings, import.meta.dirname)] })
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
  if (options.jobs) {
    const { scan, advance } = options.jobs;
    builder = builder
      .overrideProvider(ScanService)
      .useValue({ scan: summarised(scan) })
      .overrideProvider(ChangeWorkflow)
      .useValue({ advance: summarised(advance) });
  }
  const app = (await builder.compile()).createNestApplication({ ...HTTP_OPTIONS, logger: false });
  configureHttp(app);
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, port, get: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init) };
}
