import { Controller, Get, Header, Inject, Query } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { z } from 'zod';
import type { AppConfig } from '../../configuration/config.js';
import { CONFIG } from '../../configuration/configuration.module.js';
import { JobsService } from '../../jobs/jobs.service.js';
import { ChangeViews } from '../changes/change-views.js';
import { RefusalViews } from '../refusals/refusal-views.js';
import { renderPage } from './page.js';
import { PAGE_POLICY } from './page.style.js';

const pageQuerySchema = z.object({ refresh: z.enum(['on', 'off']).default('on') });

/** For people. Programs have the routes in the documentation. */
@ApiExcludeController()
@Controller()
export class StatusController {
  constructor(
    @Inject(ChangeViews) private readonly changes: ChangeViews,
    @Inject(RefusalViews) private readonly refusals: RefusalViews,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Content-Security-Policy', PAGE_POLICY)
  page(@Query({ schema: pageQuerySchema }) { refresh }: z.output<typeof pageQuerySchema>): string {
    const { repo, dryRun } = this.config;
    const scan = this.jobs.status('scan');
    return renderPage({
      repo: repo ? `${repo.owner}/${repo.name}` : 'no repository',
      dryRun,
      ...this.changes.all(),
      refusals: this.refusals.all(),
      lastScanAt: scan.lastSuccessAt,
      lastScanOk: scan.lastOk,
      refresh: refresh === 'on',
    });
  }
}
