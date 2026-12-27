import { ConfigurableModuleBuilder, Module } from '@nestjs/common';
import { CLOUD, type Cloud } from '../core/ports.js';

export interface AwsOptions {
  /** For resources whose state names no region. */
  fallbackRegion: string;
  /** Stands in for the real account. */
  cloud?: Cloud | undefined;
}

const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } = new ConfigurableModuleBuilder<AwsOptions>({
  moduleName: 'Aws',
}).build();

@Module({
  providers: [
    {
      provide: CLOUD,
      useFactory: async ({ fallbackRegion, cloud }: AwsOptions): Promise<Cloud> => {
        if (cloud) return cloud;
        // The SDK is slow to load, so nothing pays for it before it is needed.
        const { AwsCloud } = await import('./cloud.js');
        return new AwsCloud({ fallbackRegion });
      },
      inject: [MODULE_OPTIONS_TOKEN],
    },
  ],
  exports: [CLOUD],
})
export class AwsModule extends ConfigurableModuleClass {}
