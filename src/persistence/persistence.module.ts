import { ConfigurableModuleBuilder, Module } from '@nestjs/common';
import type { ChangeState } from '../core/lifecycle.js';
import { CHANGE_STORE, NOTIFICATION_OUTBOX } from '../core/ports.js';
import { SqliteChangeStore } from './sqlite-change-store.js';

export interface PersistenceOptions {
  /** The SQLite file, or `:memory:`. */
  path: string;
  /** Moves into these states are kept in the outbox until they are delivered. None by default. */
  notify?: readonly ChangeState[];
}

const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } = new ConfigurableModuleBuilder<PersistenceOptions>({
  moduleName: 'Persistence',
}).build();

@Module({
  providers: [
    {
      provide: CHANGE_STORE,
      useFactory: ({ path, notify = [] }: PersistenceOptions) => new SqliteChangeStore(path, { notify }),
      inject: [MODULE_OPTIONS_TOKEN],
    },
    // One object holds the connection, because a move and its notification share a transaction.
    { provide: NOTIFICATION_OUTBOX, useFactory: (store: SqliteChangeStore) => store.outbox, inject: [CHANGE_STORE] },
  ],
  exports: [CHANGE_STORE, NOTIFICATION_OUTBOX],
})
export class PersistenceModule extends ConfigurableModuleClass {}
