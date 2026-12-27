import { ConfigurableModuleBuilder, Module } from '@nestjs/common';
import { FORGE } from '../core/ports.js';
import { createOctokit, type GitHubCredentials } from './auth.js';
import { GitHubForge, type GitHubForgeConfig } from './forge.js';

export interface GitHubOptions extends GitHubForgeConfig {
  credentials: GitHubCredentials;
  /** API root of GitHub Enterprise Server. Null for GitHub.com. */
  baseUrl: string | null;
}

const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } = new ConfigurableModuleBuilder<GitHubOptions>({
  moduleName: 'GitHub',
}).build();

@Module({
  providers: [
    {
      provide: FORGE,
      useFactory: ({ credentials, baseUrl, ...config }: GitHubOptions) =>
        new GitHubForge(createOctokit(credentials, baseUrl ? { baseUrl } : {}), config),
      inject: [MODULE_OPTIONS_TOKEN],
    },
  ],
  exports: [FORGE],
})
export class GitHubModule extends ConfigurableModuleClass {}
