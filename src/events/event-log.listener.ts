import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { type ChangeTransitioned, EVENT, type WorkflowFailure, type WorkflowNotice } from './events.js';

/** Writes every domain event to the log of the service. */
@Injectable()
export class EventLogListener {
  private readonly logger = new Logger('Workflow');

  @OnEvent(EVENT.changeTransitioned)
  onTransition({ changeId, from, to, reason }: ChangeTransitioned): void {
    this.logger.log(`${changeId}: ${from ?? 'new'} -> ${to}. ${reason}`);
  }

  @OnEvent(EVENT.notice)
  onNotice(event: WorkflowNotice): void {
    this.logger.warn(line(event));
  }

  @OnEvent(EVENT.failure)
  onFailure(event: WorkflowFailure): void {
    this.logger.error(line(event));
  }
}

function line({ about, message }: WorkflowNotice | WorkflowFailure): string {
  const subject = about.address ?? about.changeId;
  return subject ? `${subject}: ${message}` : message;
}
