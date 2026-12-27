import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { ChangeWorkflow } from '../changes/change-workflow.js';
import { failedCompletely, type RunSummary } from '../changes/run-summary.js';
import { ScanService } from '../changes/scan.service.js';
import type { AppConfig } from '../configuration/config.js';
import { CONFIG } from '../configuration/configuration.module.js';
import { CLOCK, type Clock } from '../core/ports.js';
import { MINUTE_MS } from '../core/time.js';
import { messageOf } from '../core/values.js';
import { NotificationDelivery } from '../notifications/notification-delivery.service.js';

export const JOBS = ['scan', 'advance', 'notify'] as const;
export type Job = (typeof JOBS)[number];

export interface JobStatus {
  succeeded: number;
  failed: number;
  /** Resources, changes or notifications that failed in runs that carried on with the others. */
  failedItems: number;
  lastSuccessAt: number | null;
  /** Null until the job has run once. A run that another process kept from finishing does not count. */
  lastOk: boolean | null;
  /** Null while it is not running. */
  runningSince: number | null;
}

/** The workflow survives being killed at any point, so this only avoids needless work, not damage. */
const SHUTDOWN_GRACE_MS = 10_000;

/** Costs one small query when there is nothing to send. */
const NOTIFY_INTERVAL_MINUTES = 1;

/** A killed process leaves a lease behind that lasts for minutes. Waiting for the next interval could cost a day. */
const RETRY_MS = MINUTE_MS;

/**
 * Runs one job at a time. A job that comes due while another is running waits for it, and is not queued twice: skipping
 * it instead could cost a daily scan a whole day.
 */
@Injectable()
export class JobsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Jobs');
  private readonly due = new Set<Job>();
  private readonly statuses: Record<Job, JobStatus> = {
    scan: { succeeded: 0, failed: 0, failedItems: 0, lastSuccessAt: null, lastOk: null, runningSince: null },
    advance: { succeeded: 0, failed: 0, failedItems: 0, lastSuccessAt: null, lastOk: null, runningSince: null },
    notify: { succeeded: 0, failed: 0, failedItems: 0, lastSuccessAt: null, lastOk: null, runningSince: null },
  };
  private readonly work: Record<Job, () => Promise<RunSummary | null>>;
  private readonly retries = new Map<Job, NodeJS.Timeout>();
  private working: Promise<void> | null = null;
  private stopping = false;

  constructor(
    @Inject(ScanService) scanner: ScanService,
    @Inject(ChangeWorkflow) workflow: ChangeWorkflow,
    @Inject(NotificationDelivery) private readonly notifications: NotificationDelivery,
    @Inject(SchedulerRegistry) private readonly registry: SchedulerRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {
    this.work = {
      scan: () => scanner.scan(),
      advance: () => workflow.advance(),
      notify: () => notifications.deliver(),
    };
  }

  onApplicationBootstrap(): void {
    const minutes: Record<Job, number> = {
      scan: this.config.scanIntervalMinutes,
      advance: this.config.advanceIntervalMinutes,
      notify: NOTIFY_INTERVAL_MINUTES,
    };
    for (const job of JOBS) {
      if (job === 'notify' && !this.notifications.enabled) continue;
      this.registry.addInterval(
        job,
        setInterval(() => this.request(job), minutes[job] * MINUTE_MS),
      );
      this.request(job);
    }
  }

  /** The first shutdown phase, so the workflow still has its database while the running job finishes. */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.due.clear();
    for (const job of JOBS) if (this.registry.doesExist('interval', job)) this.registry.deleteInterval(job);
    for (const retry of this.retries.values()) clearTimeout(retry);
    if (!this.working) return;
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((done) => {
      timer = setTimeout(done, SHUTDOWN_GRACE_MS);
    });
    await Promise.race([this.working, grace]);
    clearTimeout(timer);
  }

  /** False if the job will not run because the process is stopping. */
  request(job: Job): boolean {
    if (this.stopping) return false;
    this.due.add(job);
    this.working ??= this.drain();
    return true;
  }

  status(job: Job): Readonly<JobStatus> {
    return this.statuses[job];
  }

  private async drain(): Promise<void> {
    // Lets `working` be set before the first job starts.
    await Promise.resolve();
    for (let job = this.next(); job; job = this.next()) await this.run(job);
    this.working = null;
  }

  private next(): Job | undefined {
    const job = JOBS.find((candidate) => this.due.has(candidate));
    if (job) this.due.delete(job);
    return job;
  }

  private async run(job: Job): Promise<void> {
    const status = this.statuses[job];
    status.runningSince = this.clock.now();
    try {
      const summary = await this.work[job]();
      if (summary === null) {
        this.retryLater(job);
        return;
      }
      status.failedItems += summary.failed;
      // One change that keeps failing must not make every tick look broken, but a scan that saw nothing is no scan.
      if (job === 'scan' && failedCompletely(summary)) {
        throw new Error(`none of the ${summary.checked} resources could be evaluated`);
      }
      status.succeeded++;
      status.lastSuccessAt = this.clock.now();
      status.lastOk = true;
    } catch (error) {
      status.failed++;
      status.lastOk = false;
      this.logger.error(`${job} failed: ${messageOf(error)}`);
    } finally {
      status.runningSince = null;
    }
  }

  private retryLater(job: Job): void {
    if (this.stopping) return;
    clearTimeout(this.retries.get(job));
    this.retries.set(
      job,
      setTimeout(() => this.request(job), RETRY_MS),
    );
  }
}
