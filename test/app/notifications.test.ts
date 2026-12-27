import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app/app.module.js';
import { loadServiceSettings } from '../../src/configuration/config.js';
import { CHANGE_STORE, NOTIFICATION_OUTBOX, type NotificationOutbox } from '../../src/core/ports.js';
import { NotificationDelivery } from '../../src/notifications/notification-delivery.service.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { loadShop, SimWorld } from '../../src/sim/world.js';
import { change } from '../changes/sample.js';
import { startHttpApp } from '../support/http-app.js';
import { Receiver } from '../support/receiver.js';

const shop = await loadShop();

describe('the running application', () => {
  const receiver = new Receiver();
  let app: INestApplication;
  let url: string;
  beforeEach(async () => {
    url = await receiver.start();
  });
  afterEach(async () => {
    await app.close();
    await receiver.stop();
  });

  it('announces the pull requests it opens, and counts what the webhook did not take', async () => {
    receiver.answers = [200, 200, 503];
    const started = await startHttpApp({
      world: new SimWorld(shop),
      store: new SqliteChangeStore(':memory:', { notify: ['pr_open'] }),
      webhook: { url, secret: null },
    });
    app = started.app;
    await vi.waitFor(async () => {
      const metrics = await (await started.get('/metrics')).text();
      expect(metrics).toContain('terratrim_job_failed_items_total{job="notify"} 1\n');
      expect(metrics).toContain('terratrim_notifications_pending 2\n');
      expect(metrics).toContain('terratrim_notifications_given_up_total 0\n');
    });
    expect(receiver.received.map(({ body }) => JSON.parse(body).type)).toEqual(Array(3).fill('change.pr_open'));
  });
});

it.each([
  ['with a webhook', {}, 1, true],
  ['without a webhook', { TERRATRIM_WEBHOOK_URL: '' }, 0, false],
  // Not even what waits since before the dry run.
  ['in a dry run', { TERRATRIM_DRY_RUN: 'true' }, 0, false],
  ['for other states only', { TERRATRIM_WEBHOOK_STATES: 'verified, stalled' }, 0, true],
])('fills and empties the outbox %s: %j', async (_, env, pending, delivers) => {
  const variables = {
    GITHUB_TOKEN: 'unused',
    TERRATRIM_REPO: 'acme/infra',
    TERRATRIM_STATE: 'unused',
    TERRATRIM_DATABASE: ':memory:',
    TERRATRIM_DRY_RUN: 'false',
    TERRATRIM_WEBHOOK_URL: 'http://127.0.0.1:1/unused',
    ...env,
  };
  const { dirname } = import.meta;
  // Compiled but not started, so no job runs.
  const module = await Test.createTestingModule({
    imports: [AppModule.forRoot(loadServiceSettings(variables, dirname), dirname)],
  }).compile();
  const store = module.get<SqliteChangeStore>(CHANGE_STORE, { strict: false });
  store.insert(change({ state: 'watching' }));
  store.transition('abc', 'watching', 'regressed', 'CPU high', 1);
  expect(module.get<NotificationOutbox>(NOTIFICATION_OUTBOX, { strict: false }).counts().pending).toBe(pending);
  expect(module.get(NotificationDelivery, { strict: false }).enabled).toBe(delivers);
  store.close();
});
