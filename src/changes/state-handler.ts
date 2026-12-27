import { DiscoveryService } from '@nestjs/core';
import type { ChangeState } from '../core/lifecycle.js';
import type { Change } from '../core/types.js';
import type { RunReads } from './run-reads.js';

/**
 * Looks at a change in one state and moves it on if the world allows. It is called again on every tick until then, also
 * after a crash halfway, so every effect must be safe to repeat.
 */
export interface StateHandler {
  handle(change: Change, reads: RunReads): Promise<void>;
}

/** Marks a provider as the handler of a state. Every state with exits in the lifecycle needs exactly one. */
export const HandlesState = DiscoveryService.createDecorator<ChangeState>();
