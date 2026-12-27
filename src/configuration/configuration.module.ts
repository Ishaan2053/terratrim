import { type DynamicModule, Module } from '@nestjs/common';
import type { AppConfig } from './config.js';

export const CONFIG = Symbol('Config');

/**
 * Global, because every configured module needs it. It takes settings that are already loaded: they come from flags, the
 * environment and a file, and mistakes in them are reported before Nest starts.
 */
@Module({})
export class ConfigurationModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: ConfigurationModule,
      global: true,
      providers: [{ provide: CONFIG, useValue: config }],
      exports: [CONFIG],
    };
  }
}
