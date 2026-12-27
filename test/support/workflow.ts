import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, type TestingModule, type TestingModuleBuilder } from '@nestjs/testing';
import { AwsModule } from '../../src/aws/aws.module.js';
import { loadCatalog } from '../../src/aws/catalog.js';
import { ChangeWorkflow } from '../../src/changes/change-workflow.js';
import { ChangesModule } from '../../src/changes/changes.module.js';
import type { WorkflowOptions } from '../../src/changes/changes.module-definition.js';
import type { RunSummary } from '../../src/changes/run-summary.js';
import { ScanService } from '../../src/changes/scan.service.js';
import { ClockModule } from '../../src/clock/clock.module.js';
import {
  CATALOG,
  CHANGE_STORE,
  type ChangeStore,
  CLOUD,
  type Clock,
  type Cloud,
  FORGE,
  type Forge,
  STATE_SOURCE,
  type StateSource,
} from '../../src/core/ports.js';
import { type DomainEvent, EVENT } from '../../src/events/events.js';
import { GitHubModule } from '../../src/github/github.module.js';
import { PersistenceModule } from '../../src/persistence/persistence.module.js';
import type { SimWorld } from '../../src/sim/world.js';
import { SIM_OPTIONS } from '../../src/sim/world.js';
import { TerraformModule } from '../../src/terraform/terraform.module.js';

export interface Ports {
  cloud: Cloud;
  forge: Forge;
  stateSource: StateSource;
  store: ChangeStore;
  clock: Clock;
}

export interface Workflow {
  scan(): Promise<RunSummary | null>;
  advance(): Promise<RunSummary | null>;
  module: TestingModule;
}

// Read once: the crash tests build hundreds of modules.
const catalog = loadCatalog();

/**
 * The real modules with test doubles behind the ports. Nothing but the doubles is replaced unless `customise` says so.
 * The module is not closed: it holds nothing open, and closing it would close the store, which belongs to the test.
 */
export async function createWorkflow(
  ports: Ports,
  options: WorkflowOptions,
  events: DomainEvent[] = [],
  customise: (builder: TestingModuleBuilder) => TestingModuleBuilder = (builder) => builder,
): Promise<Workflow> {
  const builder = Test.createTestingModule({
    imports: [
      ClockModule.forRoot(ports.clock),
      ChangesModule.registerAsync({
        imports: [
          AwsModule.register({ fallbackRegion: 'unused' }),
          GitHubModule.register({
            credentials: { token: 'unused' },
            baseUrl: null,
            owner: 'unused',
            repo: 'unused',
            baseBranch: 'unused',
            rootDir: 'unused',
          }),
          TerraformModule.register({ locations: [], cwd: '.', region: 'unused' }),
          PersistenceModule.register({ path: ':memory:' }),
        ],
        useFactory: () => options,
      }),
    ],
  })
    .overrideProvider(CLOUD)
    .useValue(ports.cloud)
    .overrideProvider(FORGE)
    .useValue(ports.forge)
    .overrideProvider(STATE_SOURCE)
    .useValue(ports.stateSource)
    .overrideProvider(CHANGE_STORE)
    .useValue(ports.store)
    .overrideProvider(CATALOG)
    .useValue(catalog);
  const module = await customise(builder).compile();
  await module.init();
  const emitter = module.get(EventEmitter2, { strict: false });
  for (const name of Object.values(EVENT)) emitter.on(name, (event: DomainEvent) => void events.push(event));
  const scanner = module.get(ScanService, { strict: false });
  const workflow = module.get(ChangeWorkflow, { strict: false });
  return { scan: () => scanner.scan(), advance: () => workflow.advance(), module };
}

export function simulatedWorkflow(
  world: SimWorld,
  store: ChangeStore,
  options: { options?: Partial<WorkflowOptions>; events?: DomainEvent[]; forge?: Forge } = {},
): Promise<Workflow> {
  const ports: Ports = {
    cloud: world.account.cloud,
    forge: options.forge ?? world.repo.forge,
    stateSource: world.terraform.stateSource,
    store,
    clock: world.clock,
  };
  return createWorkflow(ports, { ...SIM_OPTIONS, ...options.options }, options.events);
}
