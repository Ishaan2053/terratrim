import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Logger } from '@nestjs/common';

export const REQUEST_ID = 'X-Request-Id';

const PROBES = new Set(['/healthz', '/readyz', '/metrics']);
const logger = new Logger('Http');

/**
 * Middleware and not an interceptor, because interceptors never see what a guard rejects or no route matches. The id of a
 * proxy in front is kept if it is harmless to log.
 */
export function requestLog(request: IncomingMessage, response: ServerResponse, next: () => void): void {
  const started = performance.now();
  const given = request.headers['x-request-id'];
  const id = typeof given === 'string' && /^[\w.:-]{1,100}$/.test(given) ? given : randomUUID();
  response.setHeader(REQUEST_ID, id);
  // Without the query: people paste tokens into the wrong place.
  const path = pathOf(request.url);
  response.once('close', () => {
    const outcome = response.writableFinished ? '' : ' (disconnected)';
    const line = `${request.method} ${path} ${response.statusCode}${outcome} ${Math.round(performance.now() - started)}ms ${id}`;
    if (PROBES.has(path)) logger.debug(line);
    else logger.log(line);
  });
  next();
}

export const pathOf = (url = '/'): string => url.split('?', 1)[0]!;
