import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';

/**
 * Internal events published after a transaction commits. B5 announces what happened
 * to a payment; B11 will subscribe and send the notification.
 *
 * In process only: a listener registered in the web process never hears an event the
 * cron process published. That is enough for notifications, which B11 will queue as
 * jobs; nothing in the game rules may depend on a listener having run.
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

  constructor() {
    // Listeners are features, not the whole catalogue; the default cap of 10 is low.
    this.emitter.setMaxListeners(50);
  }

  /** Subscribe. Returns a function that unsubscribes, which tests use. */
  on<T>(event: DomainEvent | string, listener: (payload: T) => void): () => void {
    const wrapped = (payload: T): void => {
      try {
        listener(payload);
      } catch (error) {
        // A broken listener must never fail the request that published the event.
        this.logger.error({ err: error, event }, 'Domain event listener failed');
      }
    };
    this.emitter.on(event, wrapped);
    return () => this.emitter.off(event, wrapped);
  }

  emit<T>(event: DomainEvent | string, payload: T): void {
    this.emitter.emit(event, payload);
  }

  /** Test helper: forget every listener between cases. */
  clear(): void {
    this.emitter.removeAllListeners();
  }
}
