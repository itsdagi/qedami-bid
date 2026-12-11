import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';

/**
 * Internal events published after a transaction commits. B5 announces what happened
 * to a payment; B11 subscribes and queues the notification.
 *
 * In process only: a listener registered in the web process never hears an event the
 * cron process published. That is enough for notifications, because B11 only writes a
 * row and queues a `notification.send` job; nothing in the game rules may depend on a
 * listener having run.
 *
 * A listener may be async. Its promise is tracked rather than awaited, so publishing
 * stays synchronous and a slow listener cannot hold up the request that caused it;
 * `settled()` waits for the ones in flight, which is how the cron pass makes sure the
 * rows are written before the process exits.
 */
export const DomainEvent = {
  BIDS_CONFIRMED: 'bids.confirmed',
  BIDS_LATE: 'bids.late',
  PAYMENT_FAILED: 'payment.failed',
  PAYMENT_EXPIRED: 'payment.expired',
  PAYMENT_REFUNDED: 'payment.refunded',
  AUCTION_RESULTED: 'auction.resulted',
  /** A winner did not pay in time and the prize passed to the next unique bid. */
  WINNER_CHANGED: 'auction.winner-changed',
  AUCTION_UNCLAIMED: 'auction.unclaimed',
  /** An admin marked a prize shipped. */
  ORDER_SHIPPED: 'order.shipped',
  /** A deadline passed with the prize unpaid. */
  ORDER_FORFEITED: 'order.forfeited',
} as const;
export type DomainEvent = (typeof DomainEvent)[keyof typeof DomainEvent];

export interface PaymentEventPayload {
  paymentId: string;
  userId: string;
  auctionId?: string | null;
  amountSantim: number;
  /** How many bids the payment moved, for the message B11 will send. */
  bidCount?: number;
  reason?: string;
}

@Injectable()
export class DomainEvents {
  private readonly logger = new Logger(DomainEvents.name);
  private readonly emitter = new EventEmitter();
  private readonly inFlight = new Set<Promise<void>>();

  constructor() {
    // Listeners are features, not the whole catalogue; the default cap of 10 is low.
    this.emitter.setMaxListeners(50);
  }

  /**
   * Subscribe, with a sync or an async listener. Returns a function that unsubscribes,
   * which tests use.
   */
  on<T>(
    event: DomainEvent | string,
    listener: (payload: T) => void | Promise<void>,
  ): () => void {
    const wrapped = (payload: T): void => {
      try {
        const result = listener(payload);
        if (result instanceof Promise) this.track(event, result);
      } catch (error) {
        // A broken listener must never fail the request that published the event.
        this.logger.error({ err: error, event }, 'Domain event listener failed');
      }
    };
    this.emitter.on(event, wrapped);
    return () => this.emitter.off(event, wrapped);
  }

  /**
   * Wait for the async listeners that are still running. The cron pass calls this
   * before the process exits, so a notification queued by the last job it ran is
   * actually written; tests call it to stop guessing at timing.
   */
  async settled(): Promise<void> {
    // A listener can publish an event of its own, so drain until nothing is left.
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private track(event: DomainEvent | string, work: Promise<void>): void {
    const tracked = work
      .catch((error: unknown) => {
        this.logger.error({ err: error, event }, 'Domain event listener failed');
      })
      .finally(() => {
        this.inFlight.delete(tracked);
      });

    this.inFlight.add(tracked);
  }

  emit<T>(event: DomainEvent | string, payload: T): void {
    this.emitter.emit(event, payload);
  }

  /** Test helper: forget every listener between cases. */
  clear(): void {
    this.emitter.removeAllListeners();
  }

  /** How many async listeners are still running. For tests and diagnostics. */
  get pending(): number {
    return this.inFlight.size;
  }
}
