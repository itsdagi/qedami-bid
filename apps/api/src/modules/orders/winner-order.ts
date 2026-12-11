import type { Auction, Order, Prisma } from '@prisma/client';
import { JobsService, JobType, uniqueKeyFor } from '../jobs';

/** How long before `dueAt` the winner is reminded. B11 sends the reminders. */
export const REMINDER_HOURS_BEFORE_DUE = [24, 2];

/** The winning bid, as both B7 and B9's fallback know it. */
export interface WinningBid {
  id: string;
  userId: string;
  amountSantim: number;
}

/**
 * What a winner's order is made of, in one place: the winning amount, the auction's
 * delivery fee, and the deadline to pay both.
 *
 * B7 opens the first one when it publishes a result; B9 opens the next one when a
 * winner forfeits. Neither should be able to disagree with the other about the sum.
 */
export function winnerOrderFields(
  auction: Pick<Auction, 'id' | 'deliveryFeeSantim'>,
  winner: WinningBid,
  dueAt: Date,
): Prisma.OrderUncheckedCreateInput {
  return {
    auctionId: auction.id,
    userId: winner.userId,
    bidId: winner.id,
    itemSantim: winner.amountSantim,
    deliveryFeeSantim: auction.deliveryFeeSantim,
    totalSantim: winner.amountSantim + auction.deliveryFeeSantim,
    dueAt,
  };
}

/**
 * The deadline, and the two reminders before it. B7 calls this when it opens the first
 * order and B9 when the prize passes to somebody else, so every winner's order is
 * watched the same way.
 *
 * `order.reminder` has no handler until B11: those rows wait in the queue rather than
 * failing, because the runner only claims types something can run.
 */
export async function scheduleWinnerOrderJobs(
  jobs: JobsService,
  order: Pick<Order, 'id' | 'dueAt'>,
  now: Date,
): Promise<void> {
  await jobs.enqueue(
    JobType.ORDER_EXPIRE,
    { orderId: order.id },
    { runAt: order.dueAt, uniqueKey: uniqueKeyFor(JobType.ORDER_EXPIRE, order.id) },
  );

  for (const hours of REMINDER_HOURS_BEFORE_DUE) {
    const runAt = new Date(order.dueAt.getTime() - hours * 3_600_000);
    // A deadline closer than the reminder is simply never reminded about.
    if (runAt <= now) continue;

    await jobs.enqueue(
      JobType.ORDER_REMINDER,
      { orderId: order.id, hoursBefore: hours },
      { runAt, uniqueKey: `${uniqueKeyFor(JobType.ORDER_REMINDER, order.id)}:${hours}h` },
    );
  }
}

/**
 * Stop watching an order that will never expire — one paid by hand (B12). The
 * handlers both check the status and would do nothing anyway; cancelling means the
 * queue does not carry rows whose answer is already known.
 */
export async function cancelWinnerOrderJobs(jobs: JobsService, orderId: string): Promise<void> {
  await jobs.cancel(uniqueKeyFor(JobType.ORDER_EXPIRE, orderId));

  for (const hours of REMINDER_HOURS_BEFORE_DUE) {
    await jobs.cancel(`${uniqueKeyFor(JobType.ORDER_REMINDER, orderId)}:${hours}h`);
  }
}
