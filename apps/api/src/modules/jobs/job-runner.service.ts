import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';
import { CRON_RUNNER_LOCK_ID, SystemStateKey } from './jobs.constants';

export interface CronRunSummary {
  startedAt: string;
  finishedAt: string;
  lockAcquired: boolean;
  jobsProcessed: number;
  jobsFailed: number;
}

/**
 * The cron entry point calls `runOnce()` every minute. B1 builds the skeleton:
 * take the advisory lock so two runners never overlap, write the heartbeat, exit.
 * B14 fills in claiming and running jobs from the `Job` table.
 */
@Injectable()
export class JobRunner {
  private readonly logger = new Logger(JobRunner.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  async runOnce(): Promise<CronRunSummary> {
    const startedAt = this.clock.now();
    const lockAcquired = await this.tryLock();

    if (!lockAcquired) {
      this.logger.log('Another cron run holds the lock; exiting');
      return {
        startedAt: startedAt.toISOString(),
        finishedAt: this.clock.isoNow(),
        lockAcquired: false,
        jobsProcessed: 0,
        jobsFailed: 0,
      };
    }

    try {
      await this.writeHeartbeat();
      // B14: reset stuck jobs, run recurring tasks, claim and run due jobs.
      return {
        startedAt: startedAt.toISOString(),
        finishedAt: this.clock.isoNow(),
        lockAcquired: true,
        jobsProcessed: 0,
        jobsFailed: 0,
      };
    } finally {
      await this.unlock();
    }
  }

  /** Session-level advisory lock; released explicitly in `finally`. */
  private async tryLock(): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${CRON_RUNNER_LOCK_ID}::bigint) AS locked
    `;
    return rows[0]?.locked === true;
  }

  private async unlock(): Promise<void> {
    await this.prisma.$queryRaw`SELECT pg_advisory_unlock(${CRON_RUNNER_LOCK_ID}::bigint)`;
  }

  async writeHeartbeat(): Promise<Date> {
    const at = this.clock.now();
    const value = { at: at.toISOString(), pid: process.pid };
    await this.prisma.systemState.upsert({
      where: { key: SystemStateKey.CRON_HEARTBEAT },
      create: { key: SystemStateKey.CRON_HEARTBEAT, value },
      update: { value },
    });
    this.logger.log(`Cron heartbeat written at ${value.at}`);
    return at;
  }

  async readHeartbeat(): Promise<Date | null> {
    const row = await this.prisma.systemState.findUnique({
      where: { key: SystemStateKey.CRON_HEARTBEAT },
    });
    const at = (row?.value as { at?: string } | null)?.at;
    return at ? new Date(at) : null;
  }
}
