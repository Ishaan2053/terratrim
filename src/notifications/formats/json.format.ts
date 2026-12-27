import type { WebhookFormat } from './webhook-format.js';

/** `type`, `timestamp` and `data` as https://www.standardwebhooks.com recommends. */
export const jsonFormat: WebhookFormat = {
  render: ({ id, at, ...data }) => ({
    id,
    type: `change.${data.state}`,
    timestamp: new Date(at).toISOString(),
    data,
  }),
};
