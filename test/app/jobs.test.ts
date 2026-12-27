import type { INestApplication } from '@nestjs/common';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LEASE_MS } from '../../src/changes/workflow-lease.js';
import { DAY_MS, MINUTE_MS } from '../../src/core/time.js';
import { JobsService } from '../../src/jobs/jobs.service.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { loadShop, SimWorld } from '../../src/sim/world.js';
import { type HttpAppOptions, startHttpApp } from '../support/http-app.js';

const shop = await loadShop();
let world: SimWorld;
let store: SqliteChangeStore;
let app: INestApplication;
beforeEach(() => {
  world = new SimWorld(shop);
  store = new SqliteChangeStore(':memory:');
  // Immediates and promises stay real, so the workflow itself runs on.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

const start = async (options: Partial<HttpAppOptions> = {}) => {
  ({ app } = await startHttpApp({ world, store, ...options }));
  return app.get(JobsService);
};
/** `vi.waitFor` would move the fake clock. */
const settle = async () => {
  for (let i = 0; i < 200; i++) await new Promise((done) => setImmediate(done));
};

it('runs a scan soon after the lease of a killed process has expired, and does not claim success before', async () => {
  store.acquireLease('killed', world.clock.now(), LEASE_MS);
  const jobs = await start();
  await settle();
  expect(jobs.status('scan')).toMatchObject({ succeeded: 0, failed: 0, lastSuccessAt: null, lastOk: null });

  vi.advanceTimersByTime(MINUTE_MS);
  await settle();
  expect(jobs.status('scan').lastOk).toBeNull();

  world.clock.advance(LEASE_MS);
  vi.advanceTimersByTime(MINUTE_MS);
  await settle();
  expect(jobs.status('scan')).toMatchObject({ succeeded: 1, lastOk: true });
  expect(store.list().length).toBeGreaterThan(0);
});

it('keeps the result of the last scan that ran while another process is at work', async () => {
  const jobs = await start();
  await settle();
  const before = { ...jobs.status('scan') };
  expect(before.lastOk).toBe(true);
  store.acquireLease('other', world.clock.now(), DAY_MS);
  jobs.request('scan');
  await settle();
  expect(jobs.status('scan')).toEqual(before);
});

it('does not try again after it was stopped', async () => {
  let scans = 0;
  await start({
    jobs: {
      scan: async () => {
        scans++;
        return null;
      },
      advance: async () => {},
    },
  });
  await settle();
  await app.close();
  vi.advanceTimersByTime(10 * MINUTE_MS);
  await settle();
  expect(scans).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('counts a scan as failed when nothing could be evaluated, but not when one resource failed', async () => {
  let summary = { checked: 10, failed: 10 };
  const jobs = await start({ jobs: { scan: async () => summary, advance: async () => ({ checked: 1, failed: 1 }) } });
  await settle();
  expect(jobs.status('scan')).toMatchObject({ succeeded: 0, failed: 1, failedItems: 10, lastOk: false });
  // The only change under way keeps failing. That is counted, but the tick did its work.
  expect(jobs.status('advance')).toMatchObject({ succeeded: 1, failed: 0, failedItems: 1, lastOk: true });

  summary = { checked: 10, failed: 9 };
  jobs.request('scan');
  await settle();
  expect(jobs.status('scan')).toMatchObject({ succeeded: 1, failed: 1, failedItems: 19, lastOk: true });
  summary = { checked: 0, failed: 0 };
  jobs.request('scan');
  await settle();
  expect(jobs.status('scan')).toMatchObject({ succeeded: 2, lastOk: true });
});

it('says that it will not run a job while it is stopping', async () => {
  let finish = () => {};
  const jobs = await start({
    jobs: {
      scan: () =>
        new Promise((done) => {
          finish = done;
        }),
      advance: async () => {},
    },
  });
  expect(jobs.request('scan')).toBe(true);
  const closing = app.close();
  await settle();
  expect(jobs.request('scan')).toBe(false);
  finish();
  await closing;
});
