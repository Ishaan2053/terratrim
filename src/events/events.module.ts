import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { DomainEvents } from './domain-events.js';

/** Listeners need no import: `@OnEvent` methods are found wherever they are provided. */
@Module({
  imports: [EventEmitterModule.forRoot({ global: false })],
  providers: [DomainEvents],
  exports: [DomainEvents],
})
export class EventsModule {}
