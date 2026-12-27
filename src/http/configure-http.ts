import type { INestApplication } from '@nestjs/common';
import { serveDocs } from './openapi.js';
import { requestLog } from './request-log.js';
import { API_TOKEN } from './security/api-token.guard.js';
import { securityHeaders } from './security/security-headers.js';

export const HTTP_OPTIONS = {
  /** No route reads a body. */
  bodyParser: false,
  /** By the time the server closes, the jobs are done. A client that reads slowly must not keep the process alive. */
  forceCloseConnections: true,
} as const;

/**
 * What has to come before the routes of Nest and also cover the documentation. The rest of the HTTP layer is provided by
 * `HttpModule`. Call it before `listen`.
 */
export function configureHttp(app: INestApplication): void {
  app.use(requestLog, securityHeaders);
  serveDocs(app, { secured: app.get<string | null>(API_TOKEN, { strict: false }) !== null });
}
