import { Inject, Injectable } from '@nestjs/common';
import { Pace } from '../core/concurrency.js';
import type { FileSet, PlannedEdit } from '../core/types.js';
import { type ConsumerSearch, findConsumers } from '../terraform/find-consumers.js';
import { checkRootModule } from '../terraform/root-module.js';
import { type PlanInput, type PlanOutput, planInSteps } from '../terraform/trace.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';

/** Finds the edits that make recommendations true, in the root module this process is configured for. */
@Injectable()
export class SourcePlanner {
  constructor(@Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions) {}

  /** Throws if nothing could be planned from `files`, whatever the resources. */
  check(files: FileSet): void {
    const { rootDir, varFiles } = this.options;
    checkRootModule({ files, rootDir, varFiles });
  }

  async plan(input: Omit<PlanInput, 'rootDir' | 'varFiles'>): Promise<PlanOutput> {
    const { rootDir, varFiles } = this.options;
    const steps = planInSteps({ ...input, rootDir, varFiles });
    const pace = new Pace();
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      await pace.pause();
    }
  }

  /** The resources that use the edited values in `head`, which can be more than when they were planned in `base`. */
  consumers(head: FileSet, base: FileSet, plan: PlannedEdit): ConsumerSearch {
    const { rootDir, varFiles } = this.options;
    return findConsumers({ files: head, rootDir, varFiles }, base, plan.edits);
  }
}
