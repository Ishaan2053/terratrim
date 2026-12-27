import { resolve } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { type DynamicModule, Inject, Injectable, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { loadCatalog } from '../aws/catalog.js';
import { AwsCloud } from '../aws/cloud.js';
import { ChangeEngine, type EngineEvent } from '../change/engine.js';
import { type EngineStore, SqliteChangeStore } from '../change/store.js';
import {
  CATALOG,
  type Catalog,
  CHANGE_STORE,
  CLOCK,
  CLOUD,
  type Clock,
  type Cloud,
  CONFIG,
  FORGE,
  type Forge,
  STATE_SOURCE,
  type StateSource,
} from '../core/ports.js';
import { createOctokit, type GitHubCredentials } from '../github/auth.js';
import { GitHubForge } from '../github/forge.js';
import { FileStateSource, S3StateSource } from '../terraform/state-source.js';
import { type AppConfig, engineConfig } from './config.js';

const CREDENTIALS = Symbol('Credentials');

/** Closes the database last, after the jobs have stopped and the HTTP server no longer answers. */
@Injectable()
class StoreCloser implements OnApplicationShutdown {
  constructor(@Inject(CHANGE_STORE) private readonly store: EngineStore & { close?: () => void }) {}

  onApplicationShutdown(): void {
    this.store.close?.();
  }
}

/** The only place that decides which implementation stands behind each port. */
@Module({})
export class AdaptersModule {
  static forRoot(config: AppConfig, credentials: GitHubCredentials): DynamicModule {
    return {
      module: AdaptersModule,
      global: true,
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: CREDENTIALS, useValue: credentials },
        { provide: CLOCK, useValue: { now: () => Date.now() } satisfies Clock },
        { provide: CATALOG, useFactory: () => loadCatalog() },
        { provide: CHANGE_STORE, useFactory: (c: AppConfig) => new SqliteChangeStore(c.database), inject: [CONFIG] },
        {
          provide: CLOUD,
          useFactory: (c: AppConfig) => new AwsCloud({ fallbackRegion: c.region }),
          inject: [CONFIG],
        },
        { provide: STATE_SOURCE, useFactory: (c: AppConfig) => createStateSource(c, process.cwd()), inject: [CONFIG] },
        { provide: FORGE, useFactory: createForge, inject: [CONFIG, CREDENTIALS] },
        {
          provide: ChangeEngine,
          useFactory: (
            c: AppConfig,
            cloud: Cloud,
            forge: Forge,
            stateSource: StateSource,
            store: EngineStore,
            catalog: Catalog,
            clock: Clock,
          ) =>
            new ChangeEngine({
              cloud,
              forge,
              stateSource,
              store,
              catalog,
              clock,
              config: engineConfig(c),
              onEvent: logEvent(new Logger('Engine')),
            }),
          inject: [CONFIG, CLOUD, FORGE, STATE_SOURCE, CHANGE_STORE, CATALOG, CLOCK],
        },
        StoreCloser,
      ],
      exports: [CONFIG, CLOCK, CHANGE_STORE, ChangeEngine],
    };
  }
}

export function createStateSource(config: AppConfig, cwd: string): StateSource {
  const remote = config.state.filter((location) => location.startsWith('s3://'));
  const local = config.state.filter((location) => !location.startsWith('s3://')).map((path) => resolve(cwd, path));
  const sources: StateSource[] = [];
  if (local.length > 0) sources.push(new FileStateSource(local));
  if (remote.length > 0) {
    // The bucket may live in another region than the resources.
    const client = new S3Client({ region: config.region, followRegionRedirects: true });
    sources.push(new S3StateSource(client, remote));
  }
  return { load: async () => (await Promise.all(sources.map((source) => source.load()))).flat() };
}

function createForge(config: AppConfig, credentials: GitHubCredentials): Forge {
  if (!config.repo) throw new Error('No repository configured');
  const octokit = createOctokit(credentials, config.githubUrl ? { baseUrl: config.githubUrl } : {});
  return new GitHubForge(octokit, {
    owner: config.repo.owner,
    repo: config.repo.name,
    baseBranch: config.baseBranch,
    rootDir: config.rootDir,
  });
}

function logEvent(logger: Logger): (event: EngineEvent) => void {
  return (event) => {
    if (event.kind === 'transition') {
      logger.log(`${event.changeId}: ${event.from ?? 'new'} -> ${event.to}. ${event.reason}`);
      return;
    }
    const about = event.address ?? event.changeId;
    const line = about ? `${about}: ${event.message}` : event.message;
    if (event.kind === 'error') logger.error(line);
    else logger.warn(line);
  };
}
