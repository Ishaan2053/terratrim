import { Controller, Get, Header, Inject } from '@nestjs/common';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import type { AppConfig } from '../../configuration/config.js';
import { CONFIG } from '../../configuration/configuration.module.js';
import { type ChangeState, STATES } from '../../core/lifecycle.js';
import { CHANGE_STORE, type ChangeStore } from '../../core/ports.js';
import type { RefusalCode } from '../../core/types.js';
import { toCents } from '../../core/values.js';
import { JOBS, JobsService } from '../../jobs/jobs.service.js';
import { ChangeViews } from '../changes/change-views.js';
import { type Metric, renderMetrics } from './prometheus.js';

@Controller('metrics')
export class MetricsController {
  constructor(
    @Inject(ChangeViews) private readonly views: ChangeViews,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  @ApiOperation({ summary: 'Prometheus metrics' })
  @ApiOkResponse({ description: 'Text format 0.0.4', content: { 'text/plain': { schema: { type: 'string' } } } })
  metrics(): string {
    const { changes, unreadable } = this.views.all();
    const refused = Map.groupBy(this.store.refusals(), ({ code }): RefusalCode => code);
    const inState = (state: ChangeState) => changes.filter((change) => change.state === state);
    const metrics: Metric[] = [
      {
        name: 'terratrim_changes',
        help: 'Changes by lifecycle state.',
        type: 'gauge',
        samples: STATES.map((state) => ({ labels: { state }, value: inState(state).length })),
      },
      {
        name: 'terratrim_monthly_saving_usd',
        help: 'Estimated monthly saving at on-demand list prices, by lifecycle state.',
        type: 'gauge',
        samples: STATES.map((state) => ({
          labels: { state },
          value: toCents(inState(state).reduce((sum, { monthlySavingUsd }) => sum + monthlySavingUsd, 0)),
        })),
      },
      {
        name: 'terratrim_unreadable_changes',
        help: 'Stored changes that cannot be read.',
        type: 'gauge',
        samples: [{ value: unreadable.length }],
      },
      {
        name: 'terratrim_refusals',
        help: 'Resources the latest scan left alone, by reason.',
        type: 'gauge',
        samples: [...refused].map(([code, items]) => ({ labels: { code }, value: items.length })),
      },
      {
        name: 'terratrim_job_runs_total',
        help: 'Finished job runs since the process started.',
        type: 'counter',
        samples: JOBS.flatMap((job) => {
          const { succeeded, failed } = this.jobs.status(job);
          return [
            { labels: { job, result: 'success' }, value: succeeded },
            { labels: { job, result: 'failure' }, value: failed },
          ];
        }),
      },
      {
        name: 'terratrim_job_failed_items_total',
        help: 'Resources (scan) or changes (advance) that failed in runs since the process started.',
        type: 'counter',
        samples: JOBS.map((job) => ({ labels: { job }, value: this.jobs.status(job).failedItems })),
      },
      {
        name: 'terratrim_job_last_success_timestamp_seconds',
        help: 'When the job last succeeded, absent if it never has.',
        type: 'gauge',
        samples: JOBS.flatMap((job) => {
          const { lastSuccessAt } = this.jobs.status(job);
          return lastSuccessAt === null ? [] : [{ labels: { job }, value: lastSuccessAt / 1000 }];
        }),
      },
      {
        name: 'terratrim_dry_run',
        help: '1 while no pull requests are opened.',
        type: 'gauge',
        samples: [{ value: this.config.dryRun ? 1 : 0 }],
      },
    ];
    return renderMetrics(metrics);
  }
}
