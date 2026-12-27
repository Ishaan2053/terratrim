import { z } from 'zod';
import { STATES } from '../core/lifecycle.js';
import type { ChangeEvent } from '../core/types.js';

const stateSchema = z.enum(STATES);

const eventSchema = z.object({
  change_id: z.string(),
  at: z.number(),
  from_state: stateSchema.nullable(),
  to_state: stateSchema,
  reason: z.string(),
});

export function toEvent(raw: unknown): ChangeEvent {
  const row = eventSchema.parse(raw);
  return { changeId: row.change_id, at: row.at, from: row.from_state, to: row.to_state, reason: row.reason };
}
