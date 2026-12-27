import { Controller, HttpCode, Inject, Post } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { z } from 'zod';
import { JobsService } from '../../jobs/jobs.service.js';
import { Returns } from '../schema.js';

const scanRequestSchema = z.object({ status: z.literal('requested') }).meta({ id: 'ScanRequest' });

/** Only registered when there is an API token, because it is the one route that makes Terratrim do something. */
@Controller('scans')
export class ScansController {
  constructor(@Inject(JobsService) private readonly jobs: JobsService) {}

  @Post()
  @HttpCode(202)
  @ApiOperation({
    summary: 'Request a scan',
    description:
      'The scan starts once the running job, if any, has finished. Requests made before it starts are answered by the same scan.',
  })
  @Returns(scanRequestSchema, 'The scan will run', 202)
  request(): z.output<typeof scanRequestSchema> {
    this.jobs.request('scan');
    return { status: 'requested' };
  }
}
