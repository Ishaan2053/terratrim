import { describe, expect, it, type TestContext } from 'vitest';
import { DAY_MS } from '../../src/core/time.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { LEASE_EXPIRED_MS, messageIn, Surroundings } from './service.js';

/** Runs what `npm run build` made. `npm test` builds first. */
const TIMEOUT = 120_000;
/** Follows the change as quickly as it moves. */
const WATCHFUL = { TERRATRIM_ADVANCE_INTERVAL_MINUTES: '1' };
const ORDERS = 'aws_db_instance.orders';

async function surroundings({ onTestFinished }: TestContext): Promise<Surroundings> {
  const around = new Surroundings();
  onTestFinished(() => around.close());
  return around.open();
}

/** The only change there is, as the database has it. */
function stored({ database }: Surroundings) {
  const store = new SqliteChangeStore(database);
  try {
    const changes = store.list();
    expect(changes).toHaveLength(1);
    const { id, state } = changes[0]!;
    const leaseIsFree = store.acquireLease('test', 0, 1);
    if (leaseIsFree) store.releaseLease('test');
    return { id, state, events: store.events(id).map(({ to }) => to), leaseIsFree, ...store.outbox.counts() };
  } finally {
    store.close();
  }
}

describe.concurrent('terratrim serve, as a real process', () => {
  it.for(['before', 'after'] as const)(
    'is killed again and again, also %s GitHub opens a pull request, and still finishes one change',
    { timeout: TIMEOUT },
    async (side, context) => {
      const around = await surroundings(context);
      const { hub, world, receiver } = around;
      const original = hub.files('main');

      // `before` leaves a branch without a pull request behind, `after` a pull request that nobody recorded.
      await around.killedDuring(around.hold(side, 'POST', /pulls$/));
      await around.killedDuring(around.holdNotification());

      let service = around.start(WATCHFUL);
      await service.reaches('pr_open');
      hub.merge(1);
      await service.reaches('merged');
      await around.apply();
      expect(hub.files('main')).not.toEqual(original);
      await service.reaches('watching');
      // It looks at the change all the time, so this kill comes at any moment.
      await around.kill(service);

      world.account.grow(world.resource(ORDERS).id, 3);
      world.clock.advance(DAY_MS);
      await around.killedDuring(around.holdNotification());
      expect(stored(around).state).toBe('regressed');
      await around.killedDuring(around.hold(side, 'POST', /pulls$/));

      service = around.start(WATCHFUL);
      await service.reaches('revert_open');
      hub.merge(2);
      await around.apply();
      await service.reaches('reverted');
      await around.kill(service);

      // There is nothing left to do, and the next scan must not propose the same size again.
      service = around.start();
      await service.worked();
      await around.kill(service);

      const { id, events, pending, givenUp } = stored(around);
      expect(events).toEqual(['proposed', 'pr_open', 'merged', 'watching', 'regressed', 'revert_open', 'reverted']);
      expect(hub.pulls.map(({ head }) => head)).toEqual([`terratrim/${id}`, `terratrim/${id}-revert`]);
      expect([...hub.refs.keys()]).toEqual(['main', `terratrim/${id}`, `terratrim/${id}-revert`]);
      expect(hub.files('main')).toEqual(original);

      // The two that were never confirmed came again, and can be told by their id.
      const messages = receiver.received.map(messageIn);
      expect(messages.map(({ type }) => type)).toEqual([
        'change.pr_open',
        'change.pr_open',
        'change.regressed',
        'change.regressed',
        'change.revert_open',
      ]);
      expect(messages[1]).toEqual(messages[0]);
      expect(messages[3]).toEqual(messages[2]);
      expect(new Set(messages.map((message) => message.id)).size).toBe(3);
      expect({ pending, givenUp }).toEqual({ pending: 0, givenUp: 0 });
      for (const { log } of around.services) expect(log).not.toMatch(/ERROR|WARN/);
    },
  );

  it('opens one pull request when two processes start on a new database, and a third takes over from the one that hangs', {
    timeout: TIMEOUT,
  }, async (context) => {
    const around = await surroundings(context);
    const { hub, world, receiver } = around;
    const { held, release } = around.hold('before', 'POST', /pulls$/);
    const both = [around.start(), around.start()];
    const refused = () => both.filter(({ log }) => log.includes('Another process is already working'));
    await both[0]!.until(() => {
      expect(held()).toBe(true);
      expect(refused()).toHaveLength(1);
    });
    expect(hub.pulls).toEqual([]);

    // The one that hangs has lost its lease, but does not know.
    world.clock.advance(LEASE_EXPIRED_MS);
    const third = around.start();
    await third.worked();
    expect(hub.pulls).toHaveLength(1);

    const hanging = both.find((service) => !refused().includes(service))!;
    release();
    await hanging.worked();
    expect(hub.count('POST', /pulls$/)).toBe(2);
    expect(hub.pulls).toHaveLength(1);
    expect(stored(around)).toMatchObject({ events: ['proposed', 'pr_open'], pending: 0 });
    expect(receiver.received.map((message) => messageIn(message).type)).toEqual(['change.pr_open']);
    for (const { running, log } of around.services) {
      expect(running).toBe(true);
      expect(log).not.toContain('ERROR');
    }
  });

  // Windows has no SIGTERM: Node ends the process at once, which the tests above cover.
  it.skipIf(process.platform === 'win32')(
    'finishes the running job on SIGTERM, starts no other, and frees the lease',
    {
      timeout: TIMEOUT,
    },
    async (context) => {
      const around = await surroundings(context);
      const { held, release } = around.hold('after', 'POST', /pulls$/);
      const service = around.start();
      await service.until(() => expect(held()).toBe(true));
      const stopped = service.stop('SIGTERM');
      // Long enough for a process that does not wait to be gone.
      await new Promise((done) => setTimeout(done, 500));
      expect(service.running).toBe(true);
      release();
      // Nest ends the process with the signal it was sent, once everything is closed. A shell reports that as 143.
      expect(await stopped).toEqual({ code: null, signal: 'SIGTERM' });
      expect(stored(around)).toMatchObject({ state: 'pr_open', leaseIsFree: true, pending: 1 });
      expect(around.receiver.received).toEqual([]);
      expect(service.log).not.toMatch(/ERROR/);
    },
  );
});
