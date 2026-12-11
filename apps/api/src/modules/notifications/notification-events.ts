import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { BidStatus } from '@qedami/shared';
import { DomainEvent, DomainEvents, type PaymentEventPayload } from '../../common/domain-events';
import { PrismaService } from '../../infra/prisma.service';
import { AppConfigService } from '../../config';
import { NotificationsService } from './notifications.service';
import type { TitleData } from './templates/en';

interface ResultedPayload {
  auctionId: string;
  status: 'RESULTED' | 'NO_WINNER';
  winnerUserId: string | null;
  winningAmountSantim: number | null;
  orderId: string | null;
}

interface WinnerChangedPayload {
  auctionId: string;
  orderId: string;
  userId: string;
  winningAmountSantim: number;
  fallbackRank: number;
  dueAt: string;
}

interface OrderPayload {
  orderId: string;
  auctionId: string;
  userId: string;
}

/**
 * Where B5 to B9's events become messages.
 *
 * Each listener is async and fire-and-forget: the payment webhook that published
 * `bids.confirmed` has already answered the provider by the time this runs, and
 * `DomainEvents` keeps hold of the promise so the cron pass can wait for it before the
 * process exits. A listener that throws is logged and forgotten — a missing message
 * must never undo a payment.
 */
@Injectable()
export class NotificationEvents implements OnModuleInit {
  private readonly logger = new Logger(NotificationEvents.name);

  constructor(
    private readonly events: DomainEvents,
    private readonly notifications: NotificationsService,
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
  ) {}

  onModuleInit(): void {
    this.events.on<PaymentEventPayload>(DomainEvent.BIDS_CONFIRMED, (payload) =>
      this.bidsConfirmed(payload),
    );
    this.events.on<PaymentEventPayload>(DomainEvent.BIDS_LATE, (payload) =>
      this.simplePaymentNotice(payload, 'BIDS_LATE_REFUND'),
    );
    this.events.on<PaymentEventPayload>(DomainEvent.PAYMENT_FAILED, (payload) =>
      this.simplePaymentNotice(payload, 'PAYMENT_FAILED'),
    );
    this.events.on<PaymentEventPayload>(DomainEvent.PAYMENT_EXPIRED, (payload) =>
      this.simplePaymentNotice(payload, 'PAYMENT_FAILED'),
    );
    this.events.on<PaymentEventPayload>(DomainEvent.PAYMENT_REFUNDED, async (payload) => {
      await this.notifications.notify(payload.userId, 'REFUND_COMPLETED', {
        amountSantim: payload.amountSantim,
      });
    });
    this.events.on<ResultedPayload>(DomainEvent.AUCTION_RESULTED, (payload) =>
      this.resulted(payload),
    );
    this.events.on<WinnerChangedPayload>(DomainEvent.WINNER_CHANGED, (payload) =>
      this.winnerChanged(payload),
    );
    this.events.on<OrderPayload>(DomainEvent.ORDER_SHIPPED, (payload) =>
      this.orderNotice(payload, 'ORDER_SHIPPED'),
    );
    this.events.on<OrderPayload>(DomainEvent.ORDER_FORFEITED, (payload) =>
      this.orderNotice(payload, 'ORDER_FORFEITED'),
    );
  }

  // --- payments -------------------------------------------------------------

  /** The confirmation lists the amounts, because that is what a bidder wants to check. */
  private async bidsConfirmed(payload: PaymentEventPayload): Promise<void> {
    const bids = await this.prisma.bid.findMany({
      where: { paymentId: payload.paymentId, status: BidStatus.CONFIRMED },
      orderBy: { amountSantim: 'asc' },
      select: { amountSantim: true },
    });
    if (bids.length === 0) return;

    await this.notifications.notify(payload.userId, 'BIDS_CONFIRMED', {
      ...(await this.titlesOf(payload.auctionId)),
      amounts: bids.map((bid) => bid.amountSantim),
    });
  }

  private async simplePaymentNotice(
    payload: PaymentEventPayload,
    template: 'BIDS_LATE_REFUND' | 'PAYMENT_FAILED',
  ): Promise<void> {
    await this.notifications.notify(
      payload.userId,
      template,
      await this.titlesOf(payload.auctionId),
    );
  }

  // --- results and prizes ---------------------------------------------------

  /**
   * Everyone who took part hears that the results are out; the winner also gets the
   * message that matters, by SMS, whatever the hour.
   */
  private async resulted(payload: ResultedPayload): Promise<void> {
    const titles = await this.titlesOf(payload.auctionId);

    const participants = await this.prisma.bid.findMany({
      where: { auctionId: payload.auctionId, status: { not: BidStatus.PENDING_PAYMENT } },
      distinct: ['userId'],
      select: { userId: true },
    });

    await this.notifications.notifyMany(
      participants.map((bid) => bid.userId),
      'RESULTS_OUT',
      titles,
    );

    if (payload.winnerUserId && payload.winningAmountSantim !== null) {
      await this.notifications.notify(payload.winnerUserId, 'YOU_WON', {
        ...titles,
        amountSantim: payload.winningAmountSantim,
        hours: this.config.get('WINNER_PAYMENT_HOURS'),
      });
    }
  }

  /** The prize has passed on: the new winner is told the same thing the first one was. */
  private async winnerChanged(payload: WinnerChangedPayload): Promise<void> {
    await this.notifications.notify(payload.userId, 'YOU_WON', {
      ...(await this.titlesOf(payload.auctionId)),
      amountSantim: payload.winningAmountSantim,
      hours: this.config.get('WINNER_PAYMENT_HOURS'),
    });
  }

  private async orderNotice(
    payload: OrderPayload,
    template: 'ORDER_SHIPPED' | 'ORDER_FORFEITED',
  ): Promise<void> {
    await this.notifications.notify(
      payload.userId,
      template,
      await this.titlesOf(payload.auctionId),
    );
  }

  // --- internals ------------------------------------------------------------

  /**
   * The item's name in both languages, so one queued message reads correctly for an
   * Amharic and an English reader alike. A notification whose auction has vanished
   * says "your auction" rather than failing: the message is worth more than the name.
   */
  private async titlesOf(auctionId: string | null | undefined): Promise<TitleData> {
    const unknown = { title: 'your auction', titleAm: 'ጨረታዎ' };
    if (!auctionId) return unknown;

    const auction = await this.prisma.auction.findUnique({
      where: { id: auctionId },
      select: { titleEn: true, titleAm: true },
    });
    if (!auction) {
      this.logger.warn(`Notification refers to auction ${auctionId}, which is gone`);
      return unknown;
    }

    return { title: auction.titleEn, titleAm: auction.titleAm };
  }
}
