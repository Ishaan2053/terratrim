import { type DynamicModule, Module, type ModuleMetadata } from '@nestjs/common';
import type { AppConfig, WebhookSettings } from '../configuration/config.js';
import { CONFIG } from '../configuration/configuration.module.js';
import { CLOCK, type Clock } from '../core/ports.js';
import { jsonFormat } from './formats/json.format.js';
import { slackFormat } from './formats/slack.format.js';
import type { WebhookFormat } from './formats/webhook-format.js';
import { NotificationDelivery } from './notification-delivery.service.js';
import { WebhookClient } from './webhook-client.js';

const FORMATS: Record<AppConfig['webhookFormat'], WebhookFormat> = { json: jsonFormat, slack: slackFormat };

export interface NotificationsModuleOptions extends Pick<ModuleMetadata, 'imports'> {
  /** Null turns notifications off. */
  webhook: WebhookSettings | null;
}

/** Tells a webhook about the moves that the store has put in the outbox. */
@Module({})
export class NotificationsModule {
  /** `imports` must export CHANGE_STORE and NOTIFICATION_OUTBOX. */
  static register({ imports = [], webhook }: NotificationsModuleOptions): DynamicModule {
    return {
      module: NotificationsModule,
      imports,
      providers: [
        NotificationDelivery,
        {
          provide: WebhookClient,
          useFactory: ({ webhookFormat }: AppConfig, clock: Clock) =>
            webhook && new WebhookClient(webhook, FORMATS[webhookFormat], clock),
          inject: [CONFIG, CLOCK],
        },
      ],
      exports: [NotificationDelivery],
    };
  }
}
