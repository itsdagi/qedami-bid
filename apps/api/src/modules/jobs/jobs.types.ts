import type { Job } from '@prisma/client';

/** What a handler is told about the run it is in. */
export interface JobContext {
  job: Job;
  /** Which attempt this is, counting from 1. */
  attempt: number;
}

/**
 * One job type. Handlers must be safe to run twice: the runner can crash between
 * doing the work and marking the row `DONE`, and two cron processes can overlap in
 * ways the runner lock cannot cover (a hung run whose lease has expired).
 */
export interface JobHandler<P = Record<string, unknown>> {
  readonly type: string;
  run(payload: P, context: JobContext): Promise<void>;
}

/**
 * A task the runner does on a schedule of its own rather than from a `Job` row —
 * the sweepers and reconcilers. `SystemState` remembers when each last ran.
 */
export interface RecurringTask {
  /** `SystemState` key holding the last run, e.g. `auction.sweeper.lastRun`. */
  readonly key: string;
  /** Minimum seconds between runs. 0 means every cron run. */
  readonly everySeconds: number;
  run(): Promise<void>;
}

export const JobType = {
  AUCTION_OPEN: 'auction.open',
  AUCTION_CLOSE: 'auction.close',
  AUCTION_RESULT: 'auction.result',
  /** `closesAt − 1 h`: tells everyone holding a bid that time is nearly up (B11). */
  AUCTION_CLOSING_SOON: 'auction.closing-soon',
  PAYMENT_EXPIRE: 'payment.expire',
  PAYMENT_REFUND: 'payment.refund',
  ORDER_EXPIRE: 'order.expire',
  /** Queued by B9 at `dueAt − 24 h` and `dueAt − 2 h`; sent by B11. */
  ORDER_REMINDER: 'order.reminder',
  /** One queued message. Quiet hours move `runAt` rather than dropping it (B11). */
  NOTIFICATION_SEND: 'notification.send',
} as const;
export type JobType = (typeof JobType)[keyof typeof JobType];

/** `<type>:<entityId>`, so rescheduling moves one row instead of adding another. */
export function uniqueKeyFor(type: string, entityId: string): string {
  return `${type}:${entityId}`;
}
