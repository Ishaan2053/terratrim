import { ConfigurableModuleBuilder, Module } from '@nestjs/common';
import { FORGE } from '../core/ports.js';
import { LocalForge } from './forge.js';

export interface LocalForgeOptions {
  /** The repository, not only the root module: local modules may live next to it. */
  dir: string;
}

const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } = new ConfigurableModuleBuilder<LocalForgeOptions>({
  moduleName: 'LocalForge',
}).build();

@Module({
  providers: [
    {
      provide: FORGE,
      useFactory: ({ dir }: LocalForgeOptions) => new LocalForge(dir),
      inject: [MODULE_OPTIONS_TOKEN],
    },
  ],
  exports: [FORGE],
})
export class LocalForgeModule extends ConfigurableModuleClass {}
