import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { ACTIVE_STATES, type ChangeState } from '../core/lifecycle.js';
import { HandlesState, type StateHandler } from './state-handler.js';

/** Checks the handlers against the lifecycle at start-up: a state nobody handles would strand changes silently. */
@Injectable()
export class StateHandlerRegistry implements OnModuleInit {
  private readonly handlers = new Map<ChangeState, StateHandler>();

  constructor(@Inject(DiscoveryService) private readonly discovery: DiscoveryService) {}

  onModuleInit(): void {
    const names = new Map<ChangeState, string>();
    for (const wrapper of this.discovery.getProviders({ metadataKey: HandlesState.KEY })) {
      const state = this.discovery.getMetadataByDecorator(HandlesState, wrapper);
      if (!state || !ACTIVE_STATES.includes(state)) {
        throw new Error(`${wrapper.name} handles "${state}", which is not a state with a next step`);
      }
      const other = names.get(state);
      if (other) throw new Error(`Two handlers for state ${state}: ${other} and ${wrapper.name}`);
      names.set(state, wrapper.name);
      this.handlers.set(state, wrapper.instance as StateHandler);
    }
    const missing = ACTIVE_STATES.filter((state) => !this.handlers.has(state));
    if (missing.length > 0) throw new Error(`No handler for state ${missing.join(', ')}`);
  }

  /** Undefined for terminal states. */
  for(state: ChangeState): StateHandler | undefined {
    return this.handlers.get(state);
  }
}
