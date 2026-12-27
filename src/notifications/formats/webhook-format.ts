import type { Notification } from '../notification.js';

/** Turns a notification into the JSON document that one kind of receiver expects. */
export interface WebhookFormat {
  render(notification: Notification): object;
}
