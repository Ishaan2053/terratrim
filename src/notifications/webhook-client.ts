import { createHmac } from 'node:crypto';
import type { WebhookSettings } from '../configuration/config.js';
import type { Clock } from '../core/ports.js';
import { codeOf } from '../core/values.js';
import type { WebhookFormat } from './formats/webhook-format.js';
import type { Notification } from './notification.js';

/** On shutdown a job gets as long, so an attempt that has started can usually finish. */
const TIMEOUT_MS = 10_000;

/** Its errors never contain the URL, which is a secret, nor anything the receiver wrote. */
export class WebhookClient {
  constructor(
    private readonly webhook: WebhookSettings,
    private readonly format: WebhookFormat,
    private readonly clock: Clock,
  ) {}

  /** Rejects unless the receiver confirms with a 2xx status. */
  async send(notification: Notification): Promise<void> {
    const body = JSON.stringify(this.format.render(notification));
    const response = await this.post(body, this.headers(notification.id, body));
    // Unread, the answer would keep the connection busy.
    await response.body?.cancel().catch(() => {});
    if (response.ok) return;
    const redirect = response.status >= 300 && response.status < 400 ? ', and redirects are not followed' : '';
    throw new Error(`the receiver answered ${response.status}${redirect}`);
  }

  private async post(body: string, headers: Record<string, string>): Promise<Response> {
    try {
      return await fetch(this.webhook.url, {
        method: 'POST',
        headers,
        body,
        // It would hand the notification to an address that nobody configured.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      // Neither message nor cause is passed on: they name the host, or quote the URL.
      throw new Error(`no answer (${codeOf(error instanceof Error && error.cause ? error.cause : error)})`);
    }
  }

  /** https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md, which has libraries to verify it. */
  private headers(id: string, body: string): Record<string, string> {
    const timestamp = String(Math.floor(this.clock.now() / 1000));
    const headers = {
      'content-type': 'application/json',
      'user-agent': 'terratrim',
      'webhook-id': id,
      'webhook-timestamp': timestamp,
    };
    const { secret } = this.webhook;
    if (!secret) return headers;
    const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('base64');
    return { ...headers, 'webhook-signature': `v1,${signature}` };
  }
}
