import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, type Job } from '@prisma/client';
import { Clock } from '../../common/clock';
import { DomainEvents } from '../../common/domain-events';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { JobsService, STUCK_JOB_MINUTES } from './jobs.service';
import { CRON_LOCK_SECONDS, SystemStateKey } from './jobs.constants';

export interface CronRunSummary {
  startedAt: string;
  finishedAt: string;
  lockAcquired: boolean;
  jobsProcessed: number;
  jobsFailed: number;
  /** Keys of the recurring tasks that ran this pass. */
  recurringRan: string[];
  /** `RUNNING` rows handed back because their runner died. */
  stuckReset: number;
}

/** How many jobs one claim takes. Small, so a slow job cannot hog the minute. */
export const JOB_BATCH_SIZE = 10;

/**
 * The cron entry point calls `runOnce()` every minute. One pass: take the lock so two
 * runners never overlap, write the heartbeat, hand back jobs whose runner died, run the
 * due recurring tasks, then claim and run due jobs until the minute is nearly up. The
 * process then exits — nothing stays resident on shared hosting.
 *
 * B1 built the lock and the heartbeat; B4 added the rest so auctions can open and
 * close on time. B14 adds the full catalogue, monitoring and the admin job list.
 */
@Injectable()
export class JobRunner {
  private readonly logger = new Logger(JobRunner.name);

  /** Set while this runner holds the lock, so only it can hand the lock back. */
  private lockHolder: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
    private readonly events: DomainEvents,
  ) {}

  async runOnce(): Promise<CronRunSummary> {
    const startedAt = this.clock.now();
    const lockAcquired = await this.tryLock();

    if (!lockAcquired) {
      this.logger.log('Another cron run holds the lock; exiting');
      return this.summary(startedAt, { lockAcquired: false });
    }

    try {
      await this.writeHeartbeat();
      const stuckReset = await this.resetStuckJobs();
      const recurringRan = await this.runRecurringTasks();
      const { processed, failed } = await this.drainQueue(startedAt);

      return this.summary(startedAt, {
        lockAcquired: true,
        jobsProcessed: processed,
        jobsFailed: failed,
        recurringRan,
        stuckReset,
      });
    } finally {
      await this.unlock();

      /*
       * A job that published an event — a result, a forfeit — leaves a notification
       * listener still running, and the cron process is about to exit, so wait for the
       * row to be written. After the unlock: the listeners no longer need the lock, and
       * holding it while they drain would eat into the next minute for nothing.
       */
      await this.events.settled();
    }
  }

  // --- the pass -------------------------------------------------------------

  /** A runner that was killed leaves `RUNNING` rows nobody will ever finish. */
  async resetStuckJobs(): Promise<number> {
    const cutoff = new Date(this.clock.nowMs() - STUCK_JOB_MINUTES * 60 * 1000);
    const result = await this.prisma.job.updateMany({
      where: { status: 'RUNNING', lockedAt: { lt: cutoff } },
      data: { status: 'PENDING', lockedAt: null },
    });
    if (result.count > 0) {
      this.logger.warn(`Handed ${result.count} stuck jobs back to the queue`);
    }
    return result.count;
  }

  async runRecurringTasks(): Promise<string[]> {
    const ran: string[] = [];

    for (const task of this.jobs.recurringTasks()) {
      const lastRun = await this.readLastRun(task.key);
      const dueAt = lastRun ? lastRun.getTime() + task.everySeconds * 1000 : 0;
      if (dueAt > this.clock.nowMs()) continue;

      try {
        await task.run();
        ran.push(task.key);
      } catch (error) {
        // One broken sweeper must not stop the heartbeat or the rest of the pass.
        this.logger.error({ err: error, task: task.key }, 'Recurring task failed');
      } finally {
        await this.writeLastRun(task.key);
      }
    }

    return ran;
  }

  /** Claim and run due jobs until nothing is left or the minute is nearly spent. */
  async drainQueue(startedAt: Date): Promise<{ processed: number; failed: number }> {
    const types = this.jobs.registeredTypes();
    if (types.length === 0) return { processed: 0, failed: 0 };

    const deadline = startedAt.getTime() + this.config.get('CRON_MAX_SECONDS') * 1000;
    let processed = 0;
    let failed = 0;

    while (this.clock.nowMs() < deadline) {
      const claimed = await this.claim(types, JOB_BATCH_SIZE);
      if (claimed.length === 0) break;

      for (const job of claimed) {
        const ok = await this.runJob(job);
        processed += 1;
        if (!ok) failed += 1;
      }
    }

    return { processed, failed };
  }

  /**
   * `FOR UPDATE SKIP LOCKED` is what makes two overlapping runners safe: each claims
   * different rows instead of both taking the same one.
   */
  async claim(types: string[], batchSize: number): Promise<Job[]> {
    const now = this.clock.now();

    return this.prisma.$queryRaw<Job[]>`
      UPDATE "Job" SET
        "status" = 'RUNNING',
        "lockedAt" = ${now},
        "attempts" = "attempts" + 1,
        "updatedAt" = ${now}
      WHERE "id" IN (
        SELECT "id" FROM "Job"
        WHERE "status" = 'PENDING'
          AND "runAt" <= ${now}
          AND "type" IN (${Prisma.join(types)})
        ORDER BY "runAt"
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
    `;
  }

  /** Run one claimed job. Returns false when it ended in an error. */
  async runJob(job: Job): Promise<boolean> {
    const handler = this.jobs.handlerFor(job.type);
    if (!handler) {
      // Only reachable if a handler was unregistered between claim and run.
      await this.release(job, new Error(`No handler registered for ${job.type}`));
      return false;
    }

    try {
      await handler.run((job.payload ?? {}) as Record<string, unknown>, {
        job,
        attempt: job.attempts,
      });
      await this.prisma.job.update({
        where: { id: job.id },
        data: { status: 'DONE', lastError: null, lockedAt: null },
      });
      return true;
    } catch (error) {
      await this.release(job, error);
      return false;
    }
  }

  /** Back to `PENDING` with a growing delay, or `FAILED` once the attempts are spent. */
  private async release(job: Job, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const exhausted = job.attempts >= job.maxAttempts;

    await this.prisma.job.update({
      where: { id: job.id },
      data: exhausted
        ? { status: 'FAILED', lastError: message.slice(0, 1000), lockedAt: null }
        : {
            status: 'PENDING',
            lastError: message.slice(0, 1000),
            lockedAt: null,
            runAt: new Date(
              this.clock.nowMs() + this.jobs.backoffMinutes(job.attempts) * 60 * 1000,
            ),
          },
    });

    // B14 alerts staff on a FAILED job; for now the log is the alert.
    this.logger[exhausted ? 'error' : 'warn'](
      { jobId: job.id, type: job.type, attempts: job.attempts, err: message },
      exhausted ? 'Job failed for good' : 'Job failed; will retry',
    );
  }

  // --- plumbing -------------------------------------------------------------

  /**
   * Only one pass at a time, however many copies cPanel starts. The lock is a row in
   * `SystemState` holding "who has it and until when", taken with one conditional
   * upsert: the runner that writes its own id into the row has it, and everybody else
   * finds somebody else's id there and exits.
   *
   * This used to be a session-level `pg_try_advisory_lock`, which looked neater and was
   * wrong: Prisma hands out pooled connections, and `pg_advisory_unlock` only works on
   * the connection that took the lock. Any query between the two could move the release
   * to a different connection and leave the lock held for the life of the process. It
   * survived in production because the cron process exits every minute, but inside one
   * long-lived process — the test suite, or the API — a leaked lock stopped every later
   * pass. A lease in a row has no connection affinity, and it expires, so a runner
   * killed mid-pass does not block the next minute for longer than `CRON_LOCK_SECONDS`.
   */
  private async tryLock(): Promise<boolean> {
    const now = this.clock.now();
    const holder = `${process.pid}:${randomUUID()}`;
    const value = JSON.stringify({
      holder,
      until: new Date(now.getTime() + CRON_LOCK_SECONDS * 1000).toISOString(),
    });

    // The ISO strings are compared as `timestamptz`, never against SQL's own `now()`,
    // whose answer depends on the session's timezone.
    const rows = await this.prisma.$queryRaw<{ holder: string }[]>`
      INSERT INTO "SystemState" ("key", "value", "updatedAt")
      VALUES (${SystemStateKey.CRON_LOCK}, ${value}::jsonb, ${now})
      ON CONFLICT ("key") DO UPDATE
        SET "value" = EXCLUDED."value", "updatedAt" = EXCLUDED."updatedAt"
        WHERE ("SystemState"."value"->>'until')::timestamptz <= ${now.toISOString()}::timestamptz
      RETURNING "value"->>'holder' AS holder
    `;

    const mine = rows[0]?.holder === holder;
    if (mine) this.lockHolder = holder;
    return mine;
  }

  /** Hand the lock back, but only if it is still ours: a lease can expire mid-pass. */
  private async unlock(): Promise<void> {
    if (!this.lockHolder) return;

    const holder = this.lockHolder;
    this.lockHolder = null;

    await this.prisma.$executeRaw`
      UPDATE "SystemState"
      SET "value" = jsonb_build_object(
            'holder', ${holder}::text,
            'until', ${this.clock.isoNow()}::text
          ),
          "updatedAt" = ${this.clock.now()}
      WHERE "key" = ${SystemStateKey.CRON_LOCK}
        AND "value"->>'holder' = ${holder}
    `;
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

  private async readLastRun(key: string): Promise<Date | null> {
    const row = await this.prisma.systemState.findUnique({ where: { key } });
    const at = (row?.value as { at?: string } | null)?.at;
    return at ? new Date(at) : null;
  }

  private async writeLastRun(key: string): Promise<void> {
    const value = { at: this.clock.isoNow() };
    await this.prisma.systemState.upsert({
      where: { key },
      create: { key, value },
      update: { value },
    });
  }

  private summary(startedAt: Date, over: Partial<CronRunSummary>): CronRunSummary {
    return {
      startedAt: startedAt.toISOString(),
      finishedAt: this.clock.isoNow(),
      lockAcquired: false,
      jobsProcessed: 0,
      jobsFailed: 0,
      recurringRan: [],
      stuckReset: 0,
      ...over,
    };
  }
}
