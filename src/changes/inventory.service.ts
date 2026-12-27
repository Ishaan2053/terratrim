import { Inject, Injectable } from '@nestjs/common';
import { STATE_SOURCE, type StateSource } from '../core/ports.js';
import type { ManagedResource } from '../core/types.js';
import { parseState } from '../terraform/state.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';

/** Every resource that the configured Terraform states manage. */
@Injectable()
export class InventoryService {
  constructor(
    @Inject(STATE_SOURCE) private readonly source: StateSource,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
  ) {}

  async load(): Promise<ManagedResource[]> {
    const documents = await this.source.load();
    return documents.flatMap((document) => parseState(document, this.options.fallbackRegion));
  }
}
