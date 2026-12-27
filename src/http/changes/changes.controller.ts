import { Controller, Get, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { Returns } from '../schema.js';
import {
  type ChangeDetail,
  type ChangePage,
  type ChangesQuery,
  changeDetailSchema,
  changePageSchema,
  changesQuerySchema,
} from './change.dto.js';
import { ChangeViews } from './change-views.js';

@Controller('changes')
export class ChangesController {
  constructor(@Inject(ChangeViews) private readonly views: ChangeViews) {}

  @Get()
  @ApiOperation({
    summary: 'List changes',
    description: 'Oldest first, so changes found while you read the pages appear at the end and none is missed.',
  })
  @Returns(changePageSchema, 'One page of changes')
  list(@Query({ schema: changesQuerySchema }) query: ChangesQuery): ChangePage {
    return this.views.page(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Show one change with its evidence and history' })
  @Returns(changeDetailSchema, 'The change')
  show(@Param('id') id: string): ChangeDetail {
    const change = this.views.detail(id);
    if (!change) throw new NotFoundException('No such change');
    return change;
  }
}
