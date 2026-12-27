import { Inject, Injectable } from '@nestjs/common';
import { type PlanInput, type PlanOutput, planEdits } from '../terraform/trace.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';

/** Finds the edits that make recommendations true, in the root module this process is configured for. */
@Injectable()
export class SourcePlanner {
  constructor(@Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions) {}

  plan(input: Omit<PlanInput, 'rootDir' | 'varFiles'>): PlanOutput {
    const { rootDir, varFiles } = this.options;
    return planEdits({ ...input, rootDir, varFiles });
  }
}
