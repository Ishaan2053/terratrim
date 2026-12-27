import { type DynamicModule, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AwsModule } from '../aws/aws.module.js';
import { CatalogModule } from '../aws/catalog.module.js';
import { ChangesModule } from '../changes/changes.module.js';
import { ClockModule } from '../clock/clock.module.js';
import { type AppConfig, workflowOptions } from '../configuration/config.js';
import type { Clock, Cloud } from '../core/ports.js';
import { LocalForgeModule } from '../local/local-forge.module.js';
import { PersistenceModule } from '../persistence/persistence.module.js';
import { TerraformModule } from '../terraform/terraform.module.js';
import type { ScanReport } from './scan-report.js';
import { ScanReporter } from './scan-reporter.js';

export interface ScanOptions {
  config: AppConfig;
  /** The repository to read. */
  dir: string;
  cwd: string;
  cloud?: Cloud | undefined;
  clock?: Clock | undefined;
}

/** The workflow of `serve` over a local directory. Nothing is stored or opened. */
@Module({ imports: [CatalogModule], providers: [ScanReporter] })
export class ScanModule {
  static forRoot({ config, dir, cwd, cloud, clock }: ScanOptions): DynamicModule {
    const { region } = config;
    const forge = LocalForgeModule.register({ dir });
    const persistence = PersistenceModule.register({ path: ':memory:' });
    const changes = ChangesModule.registerAsync({
      imports: [
        AwsModule.register({ fallbackRegion: region, cloud }),
        TerraformModule.register({ locations: config.state, region, cwd }),
        forge,
        persistence,
      ],
      useFactory: () => ({ ...workflowOptions(config), dryRun: true }),
    });
    return { module: ScanModule, imports: [ClockModule.forRoot(clock), changes, forge, persistence] };
  }
}

export async function scan(options: ScanOptions): Promise<ScanReport> {
  const app = await NestFactory.createApplicationContext(ScanModule.forRoot(options), {
    logger: false,
    abortOnError: false,
  });
  try {
    return await app.get(ScanReporter).run();
  } finally {
    await app.close();
  }
}
