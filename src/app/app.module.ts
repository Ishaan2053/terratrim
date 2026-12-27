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
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PersistenceModule } from '../persistence/persistence.module.js';
import { TerraformModule } from '../terraform/terraform.module.js';

/** What `terratrim serve` runs, and the only place that decides which adapter stands behind each port. */
@Module({ providers: [EventLogListener] })
export class AppModule {
  static forRoot({ config, credentials, apiToken, ...settings }: ServiceSettings, cwd: string): DynamicModule {
    // A dry run neither records nor sends anything.
    const webhook = config.dryRun ? null : settings.webhook;
    const persistence = PersistenceModule.registerAsync({
      inject: [CONFIG],
      useFactory: ({ database, webhookStates }: AppConfig) => ({
        path: database,
        notify: webhook ? webhookStates : [],
      }),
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
          useFactory: ({ repo, githubUrl, baseBranch }: ServiceConfig) => ({
            credentials,
            baseUrl: githubUrl,
            owner: repo.owner,
            repo: repo.name,
            baseBranch,
          }),
        }),
        persistence,
      ],
      inject: [CONFIG],
      useFactory: workflowOptions,
    });
    const notifications = NotificationsModule.register({ imports: [persistence], webhook });
    const jobs = JobsModule.register({ imports: [changes, notifications] });
    return {
      module: AppModule,
      imports: [
        ConfigurationModule.forRoot(config),
        ClockModule.forRoot(),
        changes,
        notifications,
        jobs,
        HttpModule.register({ imports: [persistence, jobs], apiToken }),
      ],
    };
  }
}
