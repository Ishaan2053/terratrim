import type { Clock } from '../core/ports.js';

export class VirtualClock implements Clock {
  #now: number;

  constructor(start: number) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  advance(ms: number): void {
    if (!(ms >= 0)) throw new Error('Time only moves forward');
    this.#now += ms;
  }
}
