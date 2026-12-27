import {
  type ArgumentsHost,
  Catch,
  Controller,
  type ExceptionFilter,
  Get,
  Inject,
  ServiceUnavailableException,
  UseFilters,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ApiOperation } from '@nestjs/swagger';
import { HealthCheck, type HealthCheckResult, HealthCheckService } from '@nestjs/terminus';
import { Public } from '../security/public.decorator.js';
import { DatabaseHealthIndicator, JobsHealthIndicator, ScanHealthIndicator } from './health.indicators.js';

/** Probes know the format of Terminus, so a failed check keeps it instead of becoming a problem document. */
@Catch(ServiceUnavailableException)
export class FailedCheckFilter implements ExceptionFilter<ServiceUnavailableException> {
  constructor(@Inject(HttpAdapterHost) private readonly host: HttpAdapterHost) {}

  catch(error: ServiceUnavailableException, host: ArgumentsHost): void {
    this.host.httpAdapter.reply(host.switchToHttp().getResponse(), error.getResponse(), error.getStatus());
  }
}

@Public()
@Controller()
@UseFilters(FailedCheckFilter)
export class HealthController {
  constructor(
    @Inject(HealthCheckService) private readonly health: HealthCheckService,
    @Inject(DatabaseHealthIndicator) private readonly database: DatabaseHealthIndicator,
    @Inject(ScanHealthIndicator) private readonly scan: ScanHealthIndicator,
    @Inject(JobsHealthIndicator) private readonly jobs: JobsHealthIndicator,
  ) {}

  @Get('healthz')
  @HealthCheck()
  @ApiOperation({ summary: 'The process is up', security: [] })
  live(): Promise<HealthCheckResult> {
    return this.health.check([]);
  }

  @Get('readyz')
  @HealthCheck()
  @ApiOperation({ summary: 'The database answers, the latest scan worked and no job hangs', security: [] })
  ready(): Promise<HealthCheckResult> {
    return this.health.check([
      () => this.database.isHealthy('database'),
      () => this.scan.isHealthy('scan'),
      () => this.jobs.isHealthy('jobs'),
    ]);
  }
}
