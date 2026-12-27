import { type DynamicModule, Module } from '@nestjs/common';
import { CLOUD, FORGE, STATE_SOURCE } from '../core/ports.js';
import type { SimWorld } from './world.js';

/** Puts a pretend world behind the ports. The workflow gets those and nothing else, so it cannot look behind them. */
@Module({})
export class SimulationModule {
  static forRoot(world: SimWorld): DynamicModule {
    return {
      module: SimulationModule,
      providers: [
        { provide: CLOUD, useValue: world.account.cloud },
        { provide: FORGE, useValue: world.repo.forge },
        { provide: STATE_SOURCE, useValue: world.terraform.stateSource },
      ],
      exports: [CLOUD, FORGE, STATE_SOURCE],
    };
  }
}
