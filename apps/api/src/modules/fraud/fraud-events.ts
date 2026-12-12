import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DomainEvent, DomainEvents, type PaymentEventPayload } from '../../common/domain-events';
import { FraudSignalsService } from './fraud-signals.service';

/**
 * A confirmed payment is the moment the evidence changes: a wallet number is now
 * attached to an account, and an auction's confirmed amounts have moved. The checks
 * that depend on either run here rather than in the request — the provider has
 * already been answered by the time this fires, and a signal that fails to compute
 * must never undo a payment.
 */
@Injectable()
export class FraudEvents implements OnModuleInit {
  private readonly logger = new Logger(FraudEvents.name);

  constructor(
    private readonly events: DomainEvents,
    private readonly signals: FraudSignalsService,
  ) {}

  onModuleInit(): void {
    this.events.on<PaymentEventPayload>(DomainEvent.BIDS_CONFIRMED, (payload) =>
      this.bidsConfirmed(payload),
    );
  }

  private async bidsConfirmed(payload: PaymentEventPayload): Promise<void> {
    try {
      await this.signals.onBidsConfirmed(payload.userId, payload.auctionId ?? null);
    } catch (error) {
      this.logger.error(
        { err: error, paymentId: payload.paymentId },
        'Fraud signals failed after a payment confirmed',
      );
    }
  }
}
