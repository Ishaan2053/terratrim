import { STATUS_CODES } from 'node:http';
import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';

const fieldErrorsSchema = z.array(z.object({ path: z.string(), message: z.string() }));

/** RFC 9457, with `requestId` and `errors` as extension members. */
export const problemSchema = z.object({
  type: z.string().describe('Always about:blank: the status says it all'),
  title: z.string(),
  status: z.int(),
  detail: z.string().exactOptional(),
  instance: z.string().describe('The path that was asked for'),
  requestId: z.string().describe('Find it in the log'),
  errors: fieldErrorsSchema.exactOptional().describe('What is wrong with the input'),
});
export type Problem = z.output<typeof problemSchema>;

/**
 * Only what we, Nest or Express said about a request that was wrong gets out, or that we cannot take it now. Everything
 * else is a bare 500.
 */
export function toProblem(error: unknown, instance: string, requestId: string): Problem {
  const status = statusOf(error);
  const problem: Problem = {
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    instance,
    requestId,
  };
  const ours = error instanceof HttpException && (status < 500 || error instanceof ServiceUnavailableException);
  if (!ours) return problem;
  problem.detail = error.message;
  const body = error.getResponse();
  const errors = fieldErrorsSchema.safeParse(typeof body === 'object' && 'errors' in body ? body.errors : undefined);
  if (errors.success) problem.errors = errors.data;
  return problem;
}

function statusOf(error: unknown): number {
  if (error instanceof HttpException) return error.getStatus();
  // Express and its middleware mark their own errors like this.
  const status = error instanceof Error && 'statusCode' in error ? error.statusCode : null;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : 500;
}
