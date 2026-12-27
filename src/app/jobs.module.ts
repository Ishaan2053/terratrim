import { Inject, Injectable, Logger, Module, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { ChangeEngine } from '../change/engine.js';
import { CLOCK, type Clock, CONFIG } from '../core/ports.js';
import type { AppConfig } from './config.js';

export const JOBS = ['scan', 'advance'] as const;
export type Job = (typeof JOBS)[number];

export interface JobStatus {
  succeeded: number;
  failed: number;
  lastSuccessAt: number | null;
  /** Null until the job has run once. */
  lastOk: boolean | null;
}

const MINUTE_MS = 60_000;
/** The engine survives being killed at any point, so this only avoids needless work, not damage. */
const SHUTDOWN_GRACE_MS = 10_000;

/**
 * Runs one job at a time. A job that comes due while another is running waits for it, and is not queued twice: skipping
 * it instead could cost a daily scan a whole day.
 */
@Injectable()
export class JobsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Jobs');
  private readonly due = new Set<Job>();
  private readonly statuses: Record<Job, JobStatus> = {
    scan: { succeeded: 0, failed: 0, lastSuccessAt: null, lastOk: null },
    advance: { succeeded: 0, failed: 0, lastSuccessAt: null, lastOk: null },
  };
  private working: Promise<void> | null = null;
  private stopping = false;

  constructor(
    @Inject(ChangeEngine) private readonly engine: ChangeEngine,
    @Inject(SchedulerRegistry) private readonly registry: SchedulerRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    const minutes: Record<Job, number> = {
      scan: this.config.scanIntervalMinutes,
      advance: this.config.advanceIntervalMinutes,
    };
    for (const job of JOBS) {
      this.registry.addInterval(
        job,
        setInterval(() => this.request(job), minutes[job] * MINUTE_MS),
      );
      this.request(job);
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.due.clear();
    for (const job of JOBS) if (this.registry.doesExist('interval', job)) this.registry.deleteInterval(job);
    if (!this.working) return;
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((done) => {
      timer = setTimeout(done, SHUTDOWN_GRACE_MS);
    });
    await Promise.race([this.working, grace]);
    clearTimeout(timer);
  }

  request(job: Job): void {
    if (this.stopping) return;
    this.due.add(job);
    this.working ??= this.work();
  }

  status(job: Job): Readonly<JobStatus> {
    return this.statuses[job];
  }

  private async work(): Promise<void> {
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
    try {
      await this.engine[job]();
      status.succeeded++;
      status.lastSuccessAt = this.clock.now();
      status.lastOk = true;
    } catch (error) {
      status.failed++;
      status.lastOk = false;
      this.logger.error(`${job} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

@Module({ imports: [ScheduleModule.forRoot()], providers: [JobsService], exports: [JobsService] })
export class JobsModule {}
