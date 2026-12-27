import { ConfigurableModuleBuilder, Module } from '@nestjs/common';
import { STATE_SOURCE, type StateSource } from '../core/ports.js';
import type { StateLocations } from './state-source.js';

const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } = new ConfigurableModuleBuilder<StateLocations>({
  moduleName: 'Terraform',
}).build();

@Module({
  providers: [
    {
      provide: STATE_SOURCE,
      useFactory: async (locations: StateLocations): Promise<StateSource> => {
        // Brings the S3 client with it, which is slow to load.
        const { createStateSource } = await import('./state-source.js');
        return createStateSource(locations);
      },
      inject: [MODULE_OPTIONS_TOKEN],
    },
  ],
  exports: [STATE_SOURCE],
})
export class TerraformModule extends ConfigurableModuleClass {}
