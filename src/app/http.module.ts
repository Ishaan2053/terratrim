import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Inject,
  Module,
  NotFoundException,
  Param,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { EngineStore } from '../change/store.js';
import { CHANGE_STORE, CONFIG } from '../core/ports.js';
import type { ChangeState, RefusalCode } from '../core/types.js';
import type { AppConfig } from './config.js';
import { JOBS, JobsModule, JobsService } from './jobs.module.js';
import { PAGE_POLICY, renderPage } from './page.js';
import { type Metric, renderMetrics } from './prometheus.js';
import { changeDetail, changeSummary, readChanges, STATES, savingOf } from './views.js';

@Controller()
export class HealthController {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: EngineStore,
    @Inject(JobsService) private readonly jobs: JobsService,
  ) {}

  @Get('healthz')
  health() {
    return { status: 'ok' };
  }

  /** Ready once the database answers and the latest scan worked. Details are in the log, not here. */
  @Get('readyz')
  ready() {
    try {
      this.store.ids([]);
    } catch {
      throw new ServiceUnavailableException('The database cannot be read');
    }
    const { lastOk } = this.jobs.status('scan');
    if (lastOk === null) throw new ServiceUnavailableException('The first scan has not finished');
    if (!lastOk) throw new ServiceUnavailableException('The latest scan failed, see the log');
    return { status: 'ready' };
  }
}

@Controller()
export class ChangesController {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: EngineStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('changes')
  changes(@Query('state') state?: unknown) {
    if (state !== undefined && !STATES.includes(state as ChangeState)) {
      throw new BadRequestException(`state must be one of ${STATES.join(', ')}`);
    }
    const { changes, unreadable } = readChanges(this.store, state === undefined ? STATES : [state as ChangeState]);
    return { changes: changes.map((change) => changeSummary(change, this.config)), unreadable };
  }

  @Get('changes/:id')
  change(@Param('id') id: string) {
    const change = this.store.get(id);
    if (!change) throw new NotFoundException('No such change');
    return changeDetail(change, this.store, this.config);
  }

  @Get('refusals')
  refusals() {
    return { refusals: this.store.refusals() };
  }
}

@Controller()
export class StatusController {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: EngineStore,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Content-Security-Policy', PAGE_POLICY)
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Referrer-Policy', 'no-referrer')
  page(): string {
    const { repo, dryRun } = this.config;
    const { changes, unreadable } = readChanges(this.store);
    const scan = this.jobs.status('scan');
    return renderPage({
      repo: repo ? `${repo.owner}/${repo.name}` : 'no repository',
      dryRun,
      changes: changes.map((change) => changeSummary(change, this.config)),
      unreadable,
      refusals: this.store.refusals(),
      lastScanAt: scan.lastSuccessAt,
      lastScanOk: scan.lastOk,
    });
  }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  metrics(): string {
    const { changes, unreadable } = readChanges(this.store);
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
          value: Math.round(inState(state).reduce((sum, change) => sum + savingOf(change), 0) * 100) / 100,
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

@Module({ imports: [JobsModule], controllers: [HealthController, ChangesController, StatusController] })
export class HttpModule {}
