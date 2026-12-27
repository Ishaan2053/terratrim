import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DomainEvents } from '../../src/events/domain-events.js';
import { EVENT, WorkflowNotice } from '../../src/events/events.js';
import { EventsModule } from '../../src/events/events.module.js';

const seen: string[] = [];

@Injectable()
class Broken {
  @OnEvent(EVENT.notice, { priority: 2 })
  throws(): void {
    throw new Error('at once');
  }

  @OnEvent(EVENT.notice, { priority: 1, suppressErrors: false })
  async rejects(): Promise<void> {
    throw new Error('later');
  }
}

@Injectable()
class Working {
  @OnEvent(EVENT.notice)
  listen({ message }: WorkflowNotice): void {
    seen.push(message);
  }
}

const errors: unknown[] = [];
beforeEach(() => {
  seen.length = 0;
  errors.length = 0;
  vi.spyOn(Logger.prototype, 'error').mockImplementation((message) => void errors.push(message));
});
afterEach(() => vi.restoreAllMocks());

it('delivers to every listener although some of them fail, and logs the failures', async () => {
  const module = await Test.createTestingModule({ imports: [EventsModule], providers: [Broken, Working] }).compile();
  await module.init();
  const events = module.get(DomainEvents, { strict: false });
  expect(() => events.publish(new WorkflowNotice('hello'))).not.toThrow();
  expect(seen).toEqual(['hello']);
  await vi.waitFor(() => expect(errors.join()).toMatch(/later/));
  expect(errors.join()).toMatch(/at once/);

  // Subscribed directly, without the protection that Nest puts around `@OnEvent`.
  module.get(EventEmitter2, { strict: false }).prependListener(EVENT.notice, () => {
    throw new Error('raw');
  });
  expect(() => events.publish(new WorkflowNotice('again'))).not.toThrow();
  await vi.waitFor(() => expect(errors.join()).toMatch(/raw/));
  await module.close();
});
