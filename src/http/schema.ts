import { applyDecorators, SerializeOptions } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { z } from 'zod';
import { STATES } from '../core/lifecycle.js';

/**
 * Declares what a route answers with. The one schema documents the response and also filters it: a field that it does not
 * name never leaves the process.
 */
export const Returns = (schema: z.ZodType, description: string, status = 200) =>
  applyDecorators(SerializeOptions({ schema }), ApiResponse({ status, description, standardSchema: schema }));

/** Schemas with an `id` become shared components of the OpenAPI document. */
export const stateSchema = z.enum(STATES).meta({ id: 'ChangeState' });

/** ISO 8601 in UTC. Always our own output, so it is described and not checked. */
export const timeSchema = z.string().meta({ format: 'date-time' });

export const iso = (at: number): string => new Date(at).toISOString();
