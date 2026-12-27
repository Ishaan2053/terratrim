import { Controller, Get, Inject } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { z } from 'zod';
import { REFUSAL_CODES } from '../../core/types.js';
import { Returns } from '../schema.js';
import { RefusalViews } from './refusal-views.js';

const refusalsSchema = z
  .object({
    refusals: z.array(
      z.object({ address: z.string(), code: z.enum(REFUSAL_CODES), detail: z.string() }).meta({ id: 'Refusal' }),
    ),
  })
  .meta({ id: 'Refusals' });

@Controller('refusals')
export class RefusalsController {
  constructor(@Inject(RefusalViews) private readonly views: RefusalViews) {}

  @Get()
  @ApiOperation({ summary: 'List the resources that the latest scan left alone, with the reason' })
  @Returns(refusalsSchema, 'Every refusal of the latest scan')
  list(): z.output<typeof refusalsSchema> {
    return { refusals: this.views.all() };
  }
}
