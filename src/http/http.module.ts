import {
  BadRequestException,
  type DynamicModule,
  Module,
  type ModuleMetadata,
  StandardSchemaSerializerInterceptor,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { TerminusModule } from '@nestjs/terminus';
import { ChangeViews } from './changes/change-views.js';
import { ChangesController } from './changes/changes.controller.js';
import { EventStream } from './events/event-stream.js';
import { EventsController } from './events/events.controller.js';
import { HealthController } from './health/health.controller.js';
import { DatabaseHealthIndicator, JobsHealthIndicator, ScanHealthIndicator } from './health/health.indicators.js';
import { MetricsController } from './metrics/metrics.controller.js';
import { ProblemFilter } from './problem.filter.js';
import { RefusalViews } from './refusals/refusal-views.js';
import { RefusalsController } from './refusals/refusals.controller.js';
import { ScansController } from './scans/scans.controller.js';
import { API_TOKEN, ApiTokenGuard } from './security/api-token.guard.js';
import { HostGuard } from './security/host.guard.js';
import { StatusController } from './status/status.controller.js';

export interface HttpModuleOptions extends Pick<ModuleMetadata, 'imports'> {
  /** Null leaves the API open to everyone who can reach it, and read-only. */
  apiToken: string | null;
}

/** Views on the database and the jobs. */
@Module({
  // Its log would repeat every failed probe. The jobs and the indicators log the causes themselves.
  imports: [TerminusModule.forRoot({ logger: false })],
  controllers: [
    HealthController,
    ChangesController,
    RefusalsController,
    EventsController,
    StatusController,
    MetricsController,
  ],
  providers: [
    ChangeViews,
    RefusalViews,
    EventStream,
    DatabaseHealthIndicator,
    ScanHealthIndicator,
    JobsHealthIndicator,
    { provide: APP_FILTER, useClass: ProblemFilter },
    { provide: APP_GUARD, useClass: HostGuard },
    { provide: APP_INTERCEPTOR, useClass: StandardSchemaSerializerInterceptor },
    {
      provide: APP_PIPE,
      useValue: new StandardSchemaValidationPipe({
        exceptionFactory: (issues) =>
          new BadRequestException({
            message: 'The request is not valid',
            errors: issues.map(({ path = [], message }) => ({
              path: path.map((part) => String(typeof part === 'object' ? part.key : part)).join('.'),
              message,
            })),
          }),
      }),
    },
  ],
})
export class HttpModule {
  /** `imports` must export CHANGE_STORE, NOTIFICATION_OUTBOX and JobsService. */
  static register({ imports = [], apiToken }: HttpModuleOptions): DynamicModule {
    return {
      module: HttpModule,
      imports,
      controllers: apiToken === null ? [] : [ScansController],
      providers: [
        { provide: API_TOKEN, useValue: apiToken },
        ...(apiToken === null ? [] : [{ provide: APP_GUARD, useClass: ApiTokenGuard }]),
      ],
    };
  }
}
