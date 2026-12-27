import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { messageOf } from '../core/values.js';
import type { DomainEvent } from './events.js';

/**
 * Announces what has already happened. The database is the record: nothing may depend on a listener having run, and a
 * listener cannot fail the work it is told about.
 */
@Injectable()
export class DomainEvents {
  private readonly logger = new Logger('Events');

  constructor(@Inject(EventEmitter2) private readonly emitter: EventEmitter2) {}

  publish(event: DomainEvent): void {
    void this.deliver(event);
  }

  /** `emit` would let a synchronous listener throw into the workflow, and lose the rejection of an asynchronous one. */
  private async deliver(event: DomainEvent): Promise<void> {
    try {
      await this.emitter.emitAsync(event.name, event);
    } catch (error) {
      this.logger.error(`A listener for ${event.name} failed: ${messageOf(error)}`);
    }
  }
}
