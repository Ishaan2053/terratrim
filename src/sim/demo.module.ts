import { type DynamicModule, Injectable, Module } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ChangesModule } from '../changes/changes.module.js';
import { ClockModule } from '../clock/clock.module.js';
import { type ChangeTransitioned, EVENT, type WorkflowFailure } from '../events/events.js';
import { PersistenceModule } from '../persistence/persistence.module.js';
import { SimulationModule } from './simulation.module.js';
import { SIM_OPTIONS, type SimWorld } from './world.js';

/** Collects what happened, for the demo to print when it is ready. */
@Injectable()
export class DemoLog {
  private transitions: ChangeTransitioned[] = [];
  private failures: string[] = [];

  @OnEvent(EVENT.changeTransitioned)
  onTransition(event: ChangeTransitioned): void {
    this.transitions.push(event);
  }

  @OnEvent(EVENT.failure)
  onFailure({ message }: WorkflowFailure): void {
    this.failures.push(message);
  }

  /** What happened since the last call. A demo in which something failed must not look fine, so that throws. */
  take(): ChangeTransitioned[] {
    if (this.failures[0] !== undefined) throw new Error(this.failures[0]);
    const taken = this.transitions;
    this.transitions = [];
    return taken;
  }
}

/** The workflow of `serve`, over a simulated world. */
@Module({ providers: [DemoLog] })
export class DemoModule {
  static forRoot(world: SimWorld): DynamicModule {
    const persistence = PersistenceModule.register({ path: ':memory:' });
    const changes = ChangesModule.registerAsync({
      imports: [SimulationModule.forRoot(world), persistence],
      useFactory: () => SIM_OPTIONS,
    });
    return { module: DemoModule, imports: [ClockModule.forRoot(world.clock), changes, persistence] };
  }
}
