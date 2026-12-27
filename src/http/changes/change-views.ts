import { Inject, Injectable } from '@nestjs/common';
import type { AppConfig } from '../../configuration/config.js';
import { CONFIG } from '../../configuration/configuration.module.js';
import { STATES } from '../../core/lifecycle.js';
import { CHANGE_STORE, type ChangeStore } from '../../core/ports.js';
import {
  type ChangeDetail,
  type ChangePage,
  type ChangeSummary,
  type ChangesQuery,
  toDetail,
  toPage,
  toSummary,
} from './change.dto.js';

/** Changes as the outside sees them. One damaged row must not take a whole answer down, so it is reported beside the rest. */
@Injectable()
export class ChangeViews {
  constructor(
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Everything, oldest first. */
  all() {
    return this.read(this.store.ids(STATES));
  }

  page({ state, limit, cursor }: ChangesQuery): ChangePage {
    const { ids, next } = this.store.page(state ? [state] : STATES, limit, cursor);
    const { changes, unreadable } = this.read(ids);
    return toPage(changes, unreadable, next);
  }

  detail(id: string): ChangeDetail | null {
    const change = this.store.get(id);
    return change && toDetail(change, this.store.events(id), this.config);
  }

  private read(ids: readonly string[]) {
    const changes: ChangeSummary[] = [];
    const unreadable: string[] = [];
    for (const id of ids) {
      try {
        const change = this.store.get(id);
        if (change) changes.push(toSummary(change, this.config));
      } catch {
        unreadable.push(id);
      }
    }
    return { changes, unreadable };
  }
}
