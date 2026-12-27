import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { AnalysisModule } from '../analysis/analysis.module.js';
import { EventsModule } from '../events/events.module.js';
import { ChangeRecorder } from './change-recorder.js';
import { ChangeWorkflow } from './change-workflow.js';
import { ConfigurableModuleClass } from './changes.module-definition.js';
import { MergedHandler } from './handlers/merged.handler.js';
import { PrOpenHandler } from './handlers/pr-open.handler.js';
import { ProposedHandler } from './handlers/proposed.handler.js';
import { RegressedHandler } from './handlers/regressed.handler.js';
import { RevertOpenHandler } from './handlers/revert-open.handler.js';
import { WatchingHandler } from './handlers/watching.handler.js';
import { InventoryService } from './inventory.service.js';
import { PlacementService } from './placement.service.js';
import { ProposalRefresher } from './proposal-refresher.js';
import { PullRequestService } from './pull-request.service.js';
import { ResourceEvaluator } from './resource-evaluator.js';
import { RunReadsFactory } from './run-reads.js';
import { ScanService } from './scan.service.js';
import { SourcePlanner } from './source-planner.js';
import { StateHandlerRegistry } from './state-handler.registry.js';
import { WorkflowLease } from './workflow-lease.js';

/**
 * The workflow. It does not know what stands behind its ports: whoever registers it passes, as `imports`, the modules
 * that export CLOUD, FORGE, STATE_SOURCE and CHANGE_STORE.
 */
@Module({
  imports: [DiscoveryModule, EventsModule, AnalysisModule],
  providers: [
    ScanService,
    ChangeWorkflow,
    StateHandlerRegistry,
    ProposedHandler,
    PrOpenHandler,
    MergedHandler,
    WatchingHandler,
    RegressedHandler,
    RevertOpenHandler,
    ProposalRefresher,
    PullRequestService,
    PlacementService,
    ChangeRecorder,
    WorkflowLease,
    ResourceEvaluator,
    SourcePlanner,
    InventoryService,
    RunReadsFactory,
  ],
  exports: [ScanService, ChangeWorkflow],
})
export class ChangesModule extends ConfigurableModuleClass {}
