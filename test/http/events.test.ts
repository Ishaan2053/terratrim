import { connect } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { finalize, type Observable } from 'rxjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DomainEvents } from '../../src/events/domain-events.js';
import { ChangeTransitioned, WorkflowFailure, WorkflowNotice } from '../../src/events/events.js';
import { EventStream, HEARTBEAT_MS } from '../../src/http/events/event-stream.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { loadShop, SimWorld } from '../../src/sim/world.js';
import { IDLE, startHttpApp } from '../support/http-app.js';

const shop = await loadShop();
let app: INestApplication | undefined;
let port: number;
let events: DomainEvents;
let open = 0;

beforeEach(async () => {
  open = 0;
  const started = await startHttpApp({
    world: new SimWorld(shop),
    store: new SqliteChangeStore(':memory:'),
    jobs: IDLE,
  });
  ({ app, port } = started);
  events = app.get(DomainEvents, { strict: false });
  const service = app.get(EventStream, { strict: false });
  const stream = service.stream.bind(service);
  vi.spyOn(service, 'stream').mockImplementation((): ReturnType<typeof stream> => {
    open++;
    return stream().pipe(
      finalize(() => {
        open--;
      }),
    );
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
});

const follow = async (signal?: AbortSignal) => {
  const response = await fetch(`http://127.0.0.1:${port}/events`, signal ? { signal } : {});
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  return {
    response,
    until: async (part: string) => {
      while (!text.includes(part)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`Ended after ${text}`);
        text += value;
      }
      return text;
    },
    ended: async () => {
      while (!(await reader.read()).done);
    },
  };
};

it('sends domain events, and keeps the cause of a failure to the log', async () => {
  const { response, until } = await follow();
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  events.publish(new ChangeTransitioned('abc', 0, 'merged', 'watching', 'live\neverywhere'));
  events.publish(new WorkflowFailure('AccessDenied for arn:SECRET', { address: 'aws_instance.web' }));
  events.publish(new WorkflowNotice('last'));
  const text = await until('last');
  expect(text).toContain('event: change.transitioned\n');
  expect(text).toContain(
    'data: {"changeId":"abc","at":"1970-01-01T00:00:00.000Z","from":"merged","to":"watching","reason":"live\\neverywhere"}\n',
  );
  expect(text).toMatch(/event: workflow\.failure\nid: \d+\ndata: \{"address":"aws_instance.web"\}\n/);
  expect(text).not.toContain('SECRET');
});

it('lets go of a client that leaves', async () => {
  const leave = new AbortController();
  await follow(leave.signal);
  await vi.waitFor(() => expect(open).toBe(1));
  leave.abort();
  await vi.waitFor(() => expect(open).toBe(0));
});

it('drops a client that does not read, instead of keeping events for it', { timeout: 20_000 }, async () => {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.pause();
  socket.write('GET /events HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await vi.waitFor(() => expect(open).toBe(1));
  const message = 'x'.repeat(64 * 1024);
  // The operating system takes some megabytes before anything has to wait in this process.
  for (let sent = 0; open > 0 && sent < 2000; sent++) {
    events.publish(new WorkflowNotice(message));
    await new Promise((done) => setImmediate(done));
  }
  expect(open).toBe(0);
  socket.destroy();
});

it('ends when the application stops, so that open streams do not hold it up', async () => {
  const { ended } = await follow();
  await vi.waitFor(() => expect(open).toBe(1));
  const started = performance.now();
  await Promise.all([ended(), app!.close()]);
  app = undefined;
  expect(open).toBe(0);
  expect(performance.now() - started).toBeLessThan(3000);
});

it('sends a comment when nothing happens, and stops with the stream', () => {
  vi.useFakeTimers();
  try {
    const service = new EventStream();
    const seen: unknown[] = [];
    let done = false;
    const stream: Observable<unknown> = service.stream();
    stream.subscribe({ next: (event) => seen.push(event), complete: () => (done = true) });
    vi.advanceTimersByTime(2 * HEARTBEAT_MS);
    expect(seen).toEqual([{ comment: 'heartbeat' }, { comment: 'heartbeat' }]);
    void service.beforeApplicationShutdown();
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
