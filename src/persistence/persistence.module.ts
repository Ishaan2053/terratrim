import { ConfigurableModuleBuilder, Module } from '@nestjs/common';
import { CHANGE_STORE } from '../core/ports.js';
import { SqliteChangeStore } from './sqlite-change-store.js';

export interface PersistenceOptions {
  /** The SQLite file, or `:memory:`. */
  path: string;
}

const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } = new ConfigurableModuleBuilder<PersistenceOptions>({
  moduleName: 'Persistence',
}).build();

@Module({
  providers: [
    {
      provide: CHANGE_STORE,
      useFactory: ({ path }: PersistenceOptions) => new SqliteChangeStore(path),
      inject: [MODULE_OPTIONS_TOKEN],
    },
  ],
  exports: [CHANGE_STORE],
})
export class PersistenceModule extends ConfigurableModuleClass {}
