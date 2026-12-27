import { Injectable } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { expect, it } from 'vitest';
import { HandlesState, type StateHandler } from '../../src/changes/state-handler.js';
import { StateHandlerRegistry } from '../../src/changes/state-handler.registry.js';
import { type ChangeState, HANDLED_STATES } from '../../src/core/lifecycle.js';

function handler(name: string, state: ChangeState) {
  const type = {
    [name]: class implements StateHandler {
      async handle(): Promise<void> {}
    },
  }[name]!;
  Injectable()(type);
  HandlesState(state)(type);
  return type;
}

async function start(...handlers: ReturnType<typeof handler>[]) {
  const module = await Test.createTestingModule({
    imports: [DiscoveryModule],
    providers: [StateHandlerRegistry, ...handlers],
  }).compile();
  await module.init();
  return module.get(StateHandlerRegistry);
}

const all = () => HANDLED_STATES.map((state) => handler(`On_${state}`, state));

it('has a handler for every state with a next step, and none for the others', async () => {
  const registry = await start(...all());
  for (const state of HANDLED_STATES) expect(registry.for(state)).toBeDefined();
  expect(registry.for('verified')).toBeUndefined();
});

it('refuses to start with a missing, repeated or terminal state', async () => {
  await expect(start(...all().slice(1))).rejects.toThrow('No handler for state proposed');
  await expect(start(...all(), handler('Again', 'merged'))).rejects.toThrow(
    'Two handlers for state merged: On_merged and Again',
  );
  await expect(start(...all(), handler('Done', 'verified'))).rejects.toThrow('Done handles "verified"');
});
