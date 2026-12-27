import { Inject, Injectable, Logger } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { CHANGE_STORE, type ChangeStore, CLOCK, type Clock } from '../../core/ports.js';
import { HOUR_MS } from '../../core/time.js';
import { messageOf } from '../../core/values.js';
import { JOBS, JobsService } from '../../jobs/jobs.service.js';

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

/** Leaves plenty of room: a scan makes a handful of short requests per resource, for eight resources at a time. */
const MAX_RUN_MS = HOUR_MS;

/** Jobs run one at a time, so one that hangs stops every watch while the last scan still counts as a success. */
@Injectable()
export class JobsHealthIndicator {
  constructor(
    @Inject(HealthIndicatorService) private readonly indicators: HealthIndicatorService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  isHealthy(key: string) {
    const indicator = this.indicators.check(key);
    const now = this.clock.now();
    const hanging = JOBS.find((job) => now - (this.jobs.status(job).runningSince ?? now) >= MAX_RUN_MS);
    return hanging ? indicator.down(`${hanging} has been running for more than an hour`) : indicator.up();
  }
}
