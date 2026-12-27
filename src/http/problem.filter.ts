import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  Inject,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { toProblem } from './problem.js';
import { pathOf, REQUEST_ID } from './request-log.js';

/** Turns every error, also an unknown path, into `application/problem+json`. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  constructor(@Inject(HttpAdapterHost) private readonly host: HttpAdapterHost) {}

  catch(error: unknown, host: ArgumentsHost): void {
    const { httpAdapter } = this.host;
    const http = host.switchToHttp();
    const response = http.getResponse<ServerResponse>();
    const requestId = String(response.getHeader(REQUEST_ID) ?? '');
    const problem = toProblem(error, pathOf(httpAdapter.getRequestUrl(http.getRequest<IncomingMessage>())), requestId);
    if (problem.status >= 500 && !(error instanceof ServiceUnavailableException)) {
      this.logger.error(`Request ${requestId} failed`, error instanceof Error ? error.stack : String(error));
    }
    if (response.headersSent) {
      response.destroy();
      return;
    }
    httpAdapter.setHeader(response, 'Content-Type', 'application/problem+json; charset=utf-8');
    httpAdapter.reply(response, problem, problem.status);
  }
}
