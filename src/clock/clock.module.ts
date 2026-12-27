import { type DynamicModule, Module } from '@nestjs/common';
import { CLOCK, type Clock } from '../core/ports.js';

const systemClock: Clock = { now: () => Date.now() };

/** Global, because time is not a feature anyone should have to import. */
@Module({})
export class ClockModule {
  static forRoot(clock: Clock = systemClock): DynamicModule {
    return {
      module: ClockModule,
      global: true,
      providers: [{ provide: CLOCK, useValue: clock }],
      exports: [CLOCK],
    };
  }
}
