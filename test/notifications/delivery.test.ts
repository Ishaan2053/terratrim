import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClockModule } from '../../src/clock/clock.module.js';
import { loadConfig, loadWebhook } from '../../src/configuration/config.js';
import { ConfigurationModule } from '../../src/configuration/configuration.module.js';
import { CHANGE_STORE } from '../../src/core/ports.js';
import { HOUR_MS, MINUTE_MS } from '../../src/core/time.js';
import { NotificationDelivery } from '../../src/notifications/notification-delivery.service.js';
import { NotificationsModule } from '../../src/notifications/notifications.module.js';
import { PersistenceModule } from '../../src/persistence/persistence.module.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { change } from '../changes/sample.js';
import { Receiver } from '../support/receiver.js';

const KEY = Buffer.alloc(32, 7);
let receiver: Receiver;
let store: SqliteChangeStore;
let url: string;
let now: number;
let log: string;
beforeEach(async () => {
  receiver = new Receiver();
  url = `${await receiver.start()}/services/SECRET?key=SECRET`;
  store = new SqliteChangeStore(':memory:', { notify: ['regressed'] });
  now = Date.UTC(2026, 0, 31);
  log = '';
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      log += `${level} ${args.map(String).join(' ')}\n`;
    });
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  store.close();
  await receiver.stop();
});

async function start(env: Record<string, string> = {}, webhook = true): Promise<NotificationDelivery> {
  const variables = { TERRATRIM_REPO: 'acme/infra', ...(webhook ? { TERRATRIM_WEBHOOK_URL: url } : {}), ...env };
  const module = await Test.createTestingModule({
    imports: [
      ConfigurationModule.forRoot(loadConfig(variables, import.meta.dirname)),
      ClockModule.forRoot({ now: () => now }),
      NotificationsModule.register({
        imports: [PersistenceModule.register({ path: ':memory:' })],
        webhook: loadWebhook(variables),
      }),
    ],
  })
    .overrideProvider(CHANGE_STORE)
    .useValue(store)
    .compile();
  return module.get(NotificationDelivery);
}
function regress(id: string): void {
  store.insert(change({ id, state: 'watching', prNumber: 1 }));
  store.transition(id, 'watching', 'regressed', 'CPU high', now);
}
const ids = () => receiver.received.map(({ headers }) => headers['webhook-id']);

describe('a delivery', () => {
  it('posts each notification once, oldest first', async () => {
    const delivery = await start();
    regress('a');
    now++;
    regress('b');
    expect(await delivery.deliver()).toEqual({ checked: 2, failed: 0 });
    expect(await delivery.deliver()).toEqual({ checked: 0, failed: 0 });
    expect(receiver.received.map(({ body }) => JSON.parse(body).data.changeId)).toEqual(['a', 'b']);
    const [first] = receiver.received;
    expect(first).toMatchObject({ method: 'POST', path: '/services/SECRET?key=SECRET' });
    expect(first!.headers['content-type']).toBe('application/json');
    expect(first!.headers['webhook-id']).toBe(JSON.parse(first!.body).id);
    expect(first!.headers['webhook-signature']).toBeUndefined();
    expect(new Set(ids()).size).toBe(2);
    expect(store.outbox.counts()).toEqual({ pending: 0, givenUp: 0 });
  });

  it('is signed over id, time of the attempt and body, if there is a secret', async () => {
    const delivery = await start({ TERRATRIM_WEBHOOK_SECRET: `whsec_${KEY.toString('base64')}` });
    regress('a');
    receiver.answers = [500];
    await delivery.deliver();
    now += MINUTE_MS;
    await delivery.deliver();
    expect(receiver.received).toHaveLength(2);
    for (const [index, { headers, body }] of receiver.received.entries()) {
      const at = headers['webhook-timestamp'];
      expect(at).toBe(String(Date.UTC(2026, 0, 31, 0, index) / 1000));
      const mac = createHmac('sha256', KEY).update(`${headers['webhook-id']}.${at}.${body}`).digest('base64');
      expect(headers['webhook-signature']).toBe(`v1,${mac}`);
    }
  });

  it('can speak to Slack', async () => {
    const delivery = await start({ TERRATRIM_WEBHOOK_FORMAT: 'slack' });
    regress('a');
    await delivery.deliver();
    expect(JSON.parse(receiver.received[0]!.body)).toEqual({ text: expect.stringMatching(/^\*Regressed\*/) });
  });

  it('takes a notification that nobody else gets while it is on its way', async () => {
    const delivery = await start();
    regress('a');
    let meanwhile: unknown;
    receiver.answers = [
      (response) => {
        // An attempt may take ten seconds.
        meanwhile = store.outbox.claim(now + 10_000, now + HOUR_MS);
        response.end();
      },
    ];
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 0 });
    expect(meanwhile).toBeNull();
  });

  it('leaves the rest of a long backlog to the next run', async () => {
    const delivery = await start();
    for (let i = 0; i < 21; i++) regress(`c${i}`);
    expect(await delivery.deliver()).toEqual({ checked: 20, failed: 0 });
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 0 });
  });

  it('is off without a URL', async () => {
    const delivery = await start({}, false);
    regress('a');
    expect(delivery.enabled).toBe(false);
    expect(await delivery.deliver()).toEqual({ checked: 0, failed: 0 });
    expect(store.outbox.counts().pending).toBe(1);
  });
});

describe('a delivery that fails', () => {
  it('is repeated with the same id and body, later each time, and given up in the end', async () => {
    const delivery = await start();
    regress('a');
    receiver.answers = Array(100).fill(500);
    const waits: number[] = [];
    let last = now;
    for (; store.outbox.counts().pending > 0; now += MINUTE_MS) {
      const { checked } = await delivery.deliver();
      if (checked === 0) continue;
      waits.push((now - last) / MINUTE_MS);
      last = now;
    }
    expect(waits).toEqual([0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 360, 360]);
    expect(new Set(ids()).size).toBe(1);
    expect(new Set(receiver.received.map(({ body }) => body)).size).toBe(1);
    expect(store.outbox.counts()).toEqual({ pending: 0, givenUp: 1 });
    expect(log.match(/^warn /gm)).toHaveLength(11);
    expect(log).toMatch(/error .*regressed.*change a.*given up after 12 attempts.*answered 500/);
    now += 1000 * HOUR_MS;
    expect(await delivery.deliver()).toEqual({ checked: 0, failed: 0 });
  });

  it('ends the run, and the next run goes on with the others', async () => {
    const delivery = await start();
    regress('a');
    regress('b');
    receiver.answers = [400];
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 1 });
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 0 });
    now += MINUTE_MS;
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 0 });
    expect(receiver.received.map(({ body }) => JSON.parse(body).data.changeId)).toEqual(['a', 'b', 'a']);
  });

  it.each([301, 302, 307, 308])('does not follow a redirect: %i', async (status) => {
    const delivery = await start();
    regress('a');
    receiver.answers = [(response) => response.writeHead(status, { location: '/elsewhere' }).end()];
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 1 });
    expect(receiver.received.map(({ path }) => path)).toEqual(['/services/SECRET?key=SECRET']);
    expect(log).toContain('redirects are not followed');
  });

  it('does not wait for ever', async () => {
    const delivery = await start();
    regress('a');
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      expect(ms).toBe(10_000);
      timeout.mockRestore();
      return AbortSignal.timeout(50);
    });
    receiver.answers = [() => {}];
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 1 });
    expect(log).toContain('TimeoutError');
  });

  it('never shows the URL, whatever went wrong', async () => {
    const delivery = await start();
    regress('a');
    receiver.answers = [404, (response) => response.destroy(), (response) => response.end('partial')];
    await delivery.deliver();
    now += HOUR_MS;
    await delivery.deliver();
    await receiver.stop();
    now += HOUR_MS;
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 1 });
    expect(log).toContain('ECONNREFUSED');
    expect(log.match(/^warn /gm)).toHaveLength(3);
    expect(log).not.toMatch(/SECRET|127\.0\.0\.1|http:/);
  });

  it('does not hold up the others when the change cannot be read', async () => {
    const delivery = await start();
    regress('a');
    regress('b');
    const get = store.get.bind(store);
    vi.spyOn(store, 'get').mockImplementation((id) => {
      if (id === 'a') throw new Error('Stored change a is unreadable');
      return get(id);
    });
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 1 });
    expect(await delivery.deliver()).toEqual({ checked: 1, failed: 0 });
    expect(JSON.parse(receiver.received[0]!.body).data.changeId).toBe('b');
  });
});
