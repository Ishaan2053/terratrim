import { Inject, Injectable, Logger } from '@nestjs/common';
import type { RunSummary } from '../changes/run-summary.js';
import type { AppConfig } from '../configuration/config.js';
import { CONFIG } from '../configuration/configuration.module.js';
import {
  CHANGE_STORE,
  type ChangeStore,
  CLOCK,
  type ClaimedNotification,
  type Clock,
  NOTIFICATION_OUTBOX,
  type NotificationOutbox,
} from '../core/ports.js';
import { HOUR_MS, MINUTE_MS } from '../core/time.js';
import { messageOf } from '../core/values.js';
import { toNotification } from './notification.js';
import { WebhookClient } from './webhook-client.js';

/** With the delays below, the last attempt comes about 20 hours after the first. */
const MAX_ATTEMPTS = 12;
const MAX_DELAY_MS = 6 * HOUR_MS;
/** Longer than an attempt can take. A process that dies during one leaves the notification to be tried again after this. */
const CLAIM_MS = MINUTE_MS;
/** The jobs share one queue, so a long backlog must not keep the watches waiting. */
const MAX_PER_RUN = 20;

/**
 * Empties the outbox. It forgets a notification only after the receiver has confirmed it, so a crash in between sends it
 * again under the same id, and none is lost.
 */
@Injectable()
export class NotificationDelivery {
  private readonly logger = new Logger('Notifications');

  constructor(
    @Inject(NOTIFICATION_OUTBOX) private readonly outbox: NotificationOutbox,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(WebhookClient) private readonly client: WebhookClient | null,
  ) {}

  get enabled(): boolean {
    return this.client !== null;
  }

  async deliver(): Promise<RunSummary> {
    let checked = 0;
    while (this.client && checked < MAX_PER_RUN) {
      const now = this.clock.now();
      const claimed = this.outbox.claim(now, now + CLAIM_MS);
      if (!claimed) break;
      checked++;
      try {
        await this.client.send(this.compose(claimed));
      } catch (error) {
        this.failed(claimed, messageOf(error));
        // There is only one receiver, so the others would most likely fail too. They come first in the next run.
        return { checked, failed: 1 };
      }
      this.outbox.delivered(claimed.id);
    }
    return { checked, failed: 0 };
  }

  private compose(claimed: ClaimedNotification) {
    const change = this.store.get(claimed.event.changeId);
    if (!change) throw new Error('the change no longer exists');
    return toNotification(claimed, change, this.config);
  }

  private failed({ id, attempt, event }: ClaimedNotification, problem: string): void {
    const what = `Notification ${id} (${event.to}, change ${event.changeId})`;
    const now = this.clock.now();
    if (attempt >= MAX_ATTEMPTS) {
      this.outbox.giveUp(id, now);
      this.logger.error(`${what} was given up after ${attempt} attempts: ${problem}`);
      return;
    }
    const delay = Math.min(MINUTE_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
    this.outbox.postpone(id, now + delay);
    this.logger.warn(`${what} was not delivered: ${problem}. Next attempt in ${delay / MINUTE_MS} min`);
  }
}
