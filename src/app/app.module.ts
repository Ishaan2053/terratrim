import { type DynamicModule, Module } from '@nestjs/common';
import { AwsModule } from '../aws/aws.module.js';
import { ChangesModule } from '../changes/changes.module.js';
import { ClockModule } from '../clock/clock.module.js';
import { type AppConfig, type ServiceConfig, type ServiceSettings, workflowOptions } from '../configuration/config.js';
import { CONFIG, ConfigurationModule } from '../configuration/configuration.module.js';
import { EventLogListener } from '../events/event-log.listener.js';
import { GitHubModule } from '../github/github.module.js';
import { HttpModule } from '../http/http.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { PersistenceModule } from '../persistence/persistence.module.js';
import { TerraformModule } from '../terraform/terraform.module.js';

/** What `terratrim serve` runs, and the only place that decides which adapter stands behind each port. */
@Module({ providers: [EventLogListener] })
export class AppModule {
  static forRoot({ config, credentials, apiToken }: ServiceSettings, cwd: string): DynamicModule {
    const persistence = PersistenceModule.registerAsync({
      inject: [CONFIG],
      useFactory: ({ database }: AppConfig) => ({ path: database }),
    });
    const changes = ChangesModule.registerAsync({
      imports: [
        AwsModule.registerAsync({
          inject: [CONFIG],
          useFactory: ({ region }: AppConfig) => ({ fallbackRegion: region }),
        }),
        TerraformModule.registerAsync({
          inject: [CONFIG],
          useFactory: ({ state, region }: AppConfig) => ({ locations: state, region, cwd }),
        }),
        GitHubModule.registerAsync({
          inject: [CONFIG],
          useFactory: ({ repo, githubUrl, baseBranch, rootDir }: ServiceConfig) => ({
            credentials,
            baseUrl: githubUrl,
            owner: repo.owner,
            repo: repo.name,
            baseBranch,
            rootDir,
          }),
        }),
        persistence,
      ],
      inject: [CONFIG],
      useFactory: workflowOptions,
    });
    const jobs = JobsModule.register({ imports: [changes] });
    return {
      module: AppModule,
      imports: [
        ConfigurationModule.forRoot(config),
        ClockModule.forRoot(),
        changes,
        jobs,
        HttpModule.register({ imports: [persistence, jobs], apiToken }),
      ],
    };
  }
}
