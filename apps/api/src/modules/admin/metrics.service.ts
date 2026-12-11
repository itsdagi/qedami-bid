import { Injectable } from '@nestjs/common';
import {
  AuctionStatus,
  BidStatus,
  OrderStatus,
  PaymentPurpose,
  PaymentStatus,
  Role,
} from '@qedami/shared';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';
import { resolveMetricsRange } from './metrics.range';

/**
 * The dashboard numbers. Two kinds of figure sit side by side and it matters which is
 * which: the ones that count what happened inside the window asked for, and the ones
 * that are simply true right now — how many auctions are taking bids, how much is
 * waiting to be refunded, how many winners have not paid. A queue has no date range.
 */
export interface MetricsView {
  range: { from: string; to: string };
  /** Entry fees actually taken in the window, by the provider's own timestamp. */
  entryFeeRevenueSantim: number;
  entryFeePayments: number;
  bidsPlaced: number;
  bidsConfirmed: number;
  newUsers: number;
  /** True now, not over the window. */
  openAuctions: number;
  scheduledAuctions: number;
  awaitingResults: number;
  pendingRefunds: { count: number; amountSantim: number };
  unpaidWinnerOrders: { count: number; amountSantim: number };
}

@Injectable()
export class MetricsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  async summary(from?: string, to?: string): Promise<MetricsView> {
    const range = resolveMetricsRange(from, to, this.clock.now());
    const window = { gte: range.from, lt: range.to };

    const [
      entryFees,
      bidsPlaced,
      bidsConfirmed,
      newUsers,
      openAuctions,
      scheduledAuctions,
      awaitingResults,
      refunds,
      unpaidOrders,
    ] = await Promise.all([
      // `paidAt` is the provider's timestamp, which is the one the money arrived at.
      this.prisma.payment.aggregate({
        where: {
          purpose: PaymentPurpose.ENTRY_FEE,
          status: PaymentStatus.PAID,
          paidAt: window,
        },
        _sum: { amountSantim: true },
        _count: true,
      }),
      this.prisma.bid.count({ where: { createdAt: window } }),
      this.prisma.bid.count({
        where: { status: BidStatus.CONFIRMED, confirmedAt: window },
      }),
      this.prisma.user.count({ where: { role: Role.USER, createdAt: window } }),
      this.prisma.auction.count({ where: { status: AuctionStatus.OPEN } }),
      this.prisma.auction.count({ where: { status: AuctionStatus.SCHEDULED } }),
      this.prisma.auction.count({ where: { status: AuctionStatus.CLOSED } }),
      this.prisma.payment.aggregate({
        where: { status: PaymentStatus.REFUND_PENDING },
        _sum: { amountSantim: true },
        _count: true,
      }),
      this.prisma.order.aggregate({
        where: { status: OrderStatus.AWAITING_PAYMENT },
        _sum: { totalSantim: true },
        _count: true,
      }),
    ]);

    return {
      range: { from: range.from.toISOString(), to: range.to.toISOString() },
      entryFeeRevenueSantim: entryFees._sum.amountSantim ?? 0,
      entryFeePayments: entryFees._count,
      bidsPlaced,
      bidsConfirmed,
      newUsers,
      openAuctions,
      scheduledAuctions,
      awaitingResults,
      pendingRefunds: {
        count: refunds._count,
        amountSantim: refunds._sum.amountSantim ?? 0,
      },
      unpaidWinnerOrders: {
        count: unpaidOrders._count,
        amountSantim: unpaidOrders._sum.totalSantim ?? 0,
      },
    };
  }
}
