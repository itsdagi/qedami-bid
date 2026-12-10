import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type Job } from '@prisma/client';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';
import type { JobHandler, RecurringTask } from './jobs.types';

export interface EnqueueOptions {
  /** When the job becomes due. Defaults to now. */
  runAt?: Date;
  /** Makes the job unique: a second enqueue moves `runAt` instead of adding a row. */
  uniqueKey?: string;
  maxAttempts?: number;
}

export const DEFAULT_MAX_ATTEMPTS = 5;
/** Minutes to wait before each retry, by attempt number. */
export const RETRY_BACKOFF_MINUTES = [1, 2, 5, 10, 30];
/** A `RUNNING` job whose runner died is handed back after this long. */
export const STUCK_JOB_MINUTES = 10;

/**
 * The `Job` table: everything timed or deferred. Rows are written here by the API
 * and run by `JobRunner` from cron, because shared hosting has no always-on worker.
 *
 * B4 needs enqueueing, cancelling and the handler registry; B14 adds the full
 * catalogue, monitoring and the admin job list on top.
 */
@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);
  private readonly handlers = new Map<string, JobHandler>();
  private readonly recurring = new Map<string, RecurringTask>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  // --- registry -------------------------------------------------------------

  /** Called by each feature module as it starts; the last registration wins. */
  register(handler: JobHandler): void {
    this.handlers.set(handler.type, handler as JobHandler);
    this.logger.log(`Job handler registered: ${handler.type}`);
  }

  registerRecurring(task: RecurringTask): void {
    this.recurring.set(task.key, task);
    this.logger.log(`Recurring task registered: ${task.key}`);
  }

  handlerFor(type: string): JobHandler | undefined {
    return this.handlers.get(type);
  }

  /**
   * Types with a handler right now. The runner claims only these, so a job enqueued
   * for a section that has not been built yet waits quietly instead of burning its
   * attempts — `auction.result` is written by B4's publish but run by B7.
   */
  registeredTypes(): string[] {
    return [...this.handlers.keys()];
  }

  recurringTasks(): RecurringTask[] {
    return [...this.recurring.values()];
  }

  // --- queue ----------------------------------------------------------------

  async enqueue(
    type: string,
    payload: Record<string, unknown>,
    options: EnqueueOptions = {},
  ): Promise<Job> {
    const runAt = options.runAt ?? this.clock.now();
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const data = {
      type,
      payload: payload as Prisma.InputJsonValue,
      runAt,
      maxAttempts,
      uniqueKey: options.uniqueKey ?? null,
    };

    if (!options.uniqueKey) return this.prisma.job.create({ data });

    // Rescheduling an auction close moves one row rather than queueing a second.
    return this.prisma.job.upsert({
      where: { uniqueKey: options.uniqueKey },
      create: data,
      update: {
        type,
        payload: payload as Prisma.InputJsonValue,
        runAt,
        maxAttempts,
        status: 'PENDING',
        attempts: 0,
        lastError: null,
        lockedAt: null,
      },
    });
  }

  /** Stop a job that is no longer wanted — a cancelled auction's open and close. */
  async cancel(uniqueKey: string): Promise<boolean> {
    const result = await this.prisma.job.updateMany({
      where: { uniqueKey, status: { in: ['PENDING', 'RUNNING'] } },
      data: { status: 'DONE', lastError: 'cancelled', lockedAt: null },
    });
    return result.count > 0;
  }

  async findByUniqueKey(uniqueKey: string): Promise<Job | null> {
    return this.prisma.job.findUnique({ where: { uniqueKey } });
  }

  /** Housekeeping for B13's daily cleanup. */
  async deleteFinishedBefore(cutoff: Date): Promise<number> {
    const result = await this.prisma.job.deleteMany({
      where: { status: 'DONE', updatedAt: { lt: cutoff } },
    });
    return result.count;
  }

  /** Minutes to wait before the next attempt, capped at the last step. */
  backoffMinutes(attempt: number): number {
    const index = Math.min(Math.max(attempt, 1), RETRY_BACKOFF_MINUTES.length) - 1;
    return RETRY_BACKOFF_MINUTES[index];
  }
}
