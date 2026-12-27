import { setImmediate } from 'node:timers/promises';
import { type BeforeApplicationShutdown, Injectable, type MessageEvent } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { endWith, ignoreElements, interval, map, merge, type Observable, Subject, takeUntil } from 'rxjs';
import { type ChangeTransitioned, EVENT, type WorkflowFailure, type WorkflowNotice } from '../../events/events.js';
import { iso } from '../schema.js';

/** Shorter than the idle limit of common proxies, which is often 30 or 60 seconds. */
export const HEARTBEAT_MS = 25_000;

/** Fans domain events out to the connected clients. Nothing is kept for later: the database is the record. */
@Injectable()
export class EventStream implements BeforeApplicationShutdown {
  private readonly events = new Subject<MessageEvent>();

  @OnEvent(EVENT.changeTransitioned)
  onTransition({ name, changeId, at, from, to, reason }: ChangeTransitioned): void {
    this.events.next({ type: name, data: { changeId, at: iso(at), from, to, reason } });
  }

  @OnEvent(EVENT.notice)
  onNotice({ name, about, message }: WorkflowNotice): void {
    this.events.next({ type: name, data: { ...about, message } });
  }

  /** The message can quote AWS or GitHub, so it stays in the log. */
  @OnEvent(EVENT.failure)
  onFailure({ name, about }: WorkflowFailure): void {
    this.events.next({ type: name, data: { ...about } });
  }

  /** Never ends before the process does. Each subscription has its own heartbeat, which stops with it. */
  stream(): Observable<MessageEvent> {
    const closed = this.events.pipe(ignoreElements(), endWith(null));
    const heartbeat = interval(HEARTBEAT_MS).pipe(
      map(() => ({ comment: 'heartbeat' })),
      takeUntil(closed),
    );
    return merge(this.events, heartbeat);
  }

  /** After the jobs have drained, so their last events still go out, and before the server waits for open connections. */
  async beforeApplicationShutdown(): Promise<void> {
    this.events.complete();
    // Lets the end of each answer reach its client: closing the server cuts the connections.
    await setImmediate();
  }
}
