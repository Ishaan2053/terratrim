import { Inject, Injectable, Logger } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { CHANGE_STORE, type ChangeStore } from '../../core/ports.js';
import { messageOf } from '../../core/values.js';
import { JobsService } from '../../jobs/jobs.service.js';

/** Anyone may ask for these, so causes go to the log and not into the answer. */
@Injectable()
export class DatabaseHealthIndicator {
  private readonly logger = new Logger('Health');

  constructor(
    @Inject(HealthIndicatorService) private readonly indicators: HealthIndicatorService,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
  ) {}

  isHealthy(key: string) {
    const indicator = this.indicators.check(key);
    try {
      this.store.ids([]);
      return indicator.up();
    } catch (error) {
      this.logger.error(`The database cannot be read: ${messageOf(error)}`);
      return indicator.down('The database cannot be read');
    }
  }
}

@Injectable()
export class ScanHealthIndicator {
  constructor(
    @Inject(HealthIndicatorService) private readonly indicators: HealthIndicatorService,
    @Inject(JobsService) private readonly jobs: JobsService,
  ) {}

  isHealthy(key: string) {
    const indicator = this.indicators.check(key);
    const { lastOk } = this.jobs.status('scan');
    if (lastOk === null) return indicator.down('The first scan has not finished');
    return lastOk ? indicator.up() : indicator.down('The latest scan failed, see the log');
  }
}
