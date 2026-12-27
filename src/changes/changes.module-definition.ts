import { ConfigurableModuleBuilder } from '@nestjs/common';

export interface WorkflowOptions {
  rootDir: string;
  varFiles: string[];
  fallbackRegion: string;
  lookbackDays: number;
  periodSeconds: number;
  soakMs: number;
  watchDeadlineMs: number;
  deployDeadlineMs: number;
  maxOpenPrs: number;
  dryRun: boolean;
  minMonthlySavingUsd: number;
}

export const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN: WORKFLOW_OPTIONS } =
  new ConfigurableModuleBuilder<WorkflowOptions>({ moduleName: 'Workflow' }).build();
