import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { JobStatus } from '@qedami/shared';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';
import { RateLimitService } from '../../infra/rate-limit.service';
import { JobsService, type RecurringTask } from '../jobs';

/** `SystemState` key holding the last run. */
export const CLEANUP_KEY = 'cleanup.lastRun';

/** Daily. Nothing it deletes is urgent, so a late run costs nothing. */
export const CLEANUP_EVERY_SECONDS = 24 * 60 * 60;

/** `DONE` job rows older than this go. Long enough to answer "did it run?". */
export const DONE_JOB_RETENTION_DAYS = 30;

/** A used or expired one-time code is evidence of nothing after a week. */
export const OTP_RETENTION_DAYS = 7;

export interface CleanupSummary {
  rateLimits: number;
  doneJobs: number;
  otpCodes: number;
}

/**
 * The `cleanup` task from the job catalogue: the three tables that would otherwise
 * grow for ever without anybody ever reading the old rows. `FAILED` jobs are left
 * alone on purpose — those are the ones somebody still has to look at.
 */
@Injectable()
export class CleanupJob implements OnModuleInit {
  private readonly logger = new Logger(CleanupJob.name);

  constructor(
    private readonly jobs: JobsService,
    private readonly prisma: PrismaService,
    private readonly limits: RateLimitService,
    private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    this.jobs.registerRecurring(this.task());
  }

  private task(): RecurringTask {
    return {
      key: CLEANUP_KEY,
      everySeconds: CLEANUP_EVERY_SECONDS,
      run: async () => {
        await this.run();
      },
    };
  }

  async run(): Promise<CleanupSummary> {
    const rateLimits = await this.limits.deleteExpired();

    const doneJobs = await this.prisma.job.deleteMany({
      where: {
        status: JobStatus.DONE,
        updatedAt: { lt: this.daysAgo(DONE_JOB_RETENTION_DAYS) },
      },
    });

    // Consumed or long expired, whichever came first.
    const cutoff = this.daysAgo(OTP_RETENTION_DAYS);
    const otpCodes = await this.prisma.otpCode.deleteMany({
      where: {
        OR: [{ consumedAt: { lt: cutoff } }, { expiresAt: { lt: cutoff } }],
      },
    });

    const summary = {
      rateLimits,
      doneJobs: doneJobs.count,
      otpCodes: otpCodes.count,
    };

    if (rateLimits + doneJobs.count + otpCodes.count > 0) {
      this.logger.log(
        `Cleanup removed ${rateLimits} rate-limit counters, ${doneJobs.count} finished jobs and ${otpCodes.count} one-time codes`,
      );
    }
    return summary;
  }

  private daysAgo(days: number): Date {
    return new Date(this.clock.nowMs() - days * 24 * 60 * 60 * 1000);
  }
}
