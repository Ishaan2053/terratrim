import { type DynamicModule, Module } from '@nestjs/common';
import type { GitHubCredentials } from '../github/auth.js';
import { AdaptersModule } from './adapters.module.js';
import type { AppConfig } from './config.js';
import { HttpModule } from './http.module.js';
import { JobsModule } from './jobs.module.js';

@Module({})
export class AppModule {
  static forRoot(config: AppConfig, credentials: GitHubCredentials): DynamicModule {
    return { module: AppModule, imports: [AdaptersModule.forRoot(config, credentials), JobsModule, HttpModule] };
  }
}
