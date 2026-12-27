import { Controller, Inject, type MessageEvent, Sse } from '@nestjs/common';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import type { Observable } from 'rxjs';
import { EventStream } from './event-stream.js';

/** Characters queued for a client that stops reading. Past this Nest drops the connection, and the client may reconnect. */
const MAX_PENDING = 256 * 1024;

@Controller('events')
export class EventsController {
  constructor(@Inject(EventStream) private readonly events: EventStream) {}

  @Sse('', { maxPendingDataLength: MAX_PENDING })
  @ApiOperation({
    summary: 'Follow what happens as Server-Sent Events',
    description: [
      'Event types, each with JSON data:',
      '- `change.transitioned`: `changeId`, `at`, `from` (null for a new change), `to`, `reason`',
      '- `workflow.notice`: `message`, and `changeId` or `address` if it is about one',
      '- `workflow.failure`: `changeId` or `address`. The cause is in the log',
      '',
      'Missed events are not repeated. After connecting again, read `/changes`.',
    ].join('\n'),
  })
  @ApiOkResponse({ description: 'An endless stream', content: { 'text/event-stream': { schema: { type: 'string' } } } })
  stream(): Observable<MessageEvent> {
    return this.events.stream();
  }
}
