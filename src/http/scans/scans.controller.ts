import { Controller, HttpCode, Inject, Post, ServiceUnavailableException } from '@nestjs/common';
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
      'The scan starts once the running job, if any, has finished. Requests made before it starts are answered by the same scan. Answers 503 while the process is shutting down.',
  })
  @Returns(scanRequestSchema, 'The scan will run', 202)
  request(): z.output<typeof scanRequestSchema> {
    if (!this.jobs.request('scan')) {
      throw new ServiceUnavailableException('Terratrim is shutting down. It scans by itself when it starts again');
    }
    return { status: 'requested' };
  }
}
