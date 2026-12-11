import { Injectable } from '@nestjs/common';
import type { Auction } from '@prisma/client';
import {
  AuctionStatus,
  NotificationChannel,
  PaymentPurpose,
  PaymentStatus,
} from '@qedami/shared';
import { Clock } from '../../common/clock';
import { weakEtag } from '../../common/etag';
import { ApiError } from '../../common/errors/api-error';
import { PrismaService } from '../../infra/prisma.service';
import { EligibilityService } from '../users/eligibility.service';
import { LiveCountersService } from './live-counters.service';

/** What a countdown polls every ten seconds. */
export interface LiveView {
  status: AuctionStatus;
  closesAt: string;
  resultsAt: string;
  totalConfirmedBids: number;
  participantCount: number;
  version: number;
  /** So a countdown can correct for a wrong device clock. */
  serverTime: string;
}

/** The badge counts on the signed-in header, polled once a minute. */
export interface SummaryView {
  unreadNotifications: number;
  pendingPayments: number;
  winnerOrder: { id: string; dueAt: string } | null;
  canBid: boolean;
  canBidReason: string | null;
}

export interface Polled<T> {
  payload: T;
  etag: string;
}

/**
 * The polling endpoints. Shared hosting cannot hold WebSockets open, so the web app
 * asks again every few seconds instead — which is only cheap if an unchanged answer is
 * cheap, hence an ETag on everything here.
 */
@Injectable()
export class LiveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly counters: LiveCountersService,
    private readonly eligibility: EligibilityService,
    private readonly clock: Clock,
  ) {}

  async auctionLive(auctionId: string): Promise<Polled<LiveView>> {
    const auction = await this.prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) throw ApiError.notFound('Auction');

    const counters = await this.counters.countersFor(auctionId);
    const status = effectiveStatus(auction, this.clock.now());

    return {
      payload: {
        status,
        closesAt: auction.closesAt.toISOString(),
        resultsAt: auction.resultsAt.toISOString(),
        ...counters,
        serverTime: this.clock.isoNow(),
      },
      // Version and status are the only things that can make this answer different;
      // `serverTime` moves every second and must not force a fresh download.
      etag: weakEtag(counters.version, status),
    };
  }

  async summary(userId: string): Promise<Polled<SummaryView>> {
    const [unreadNotifications, pendingPayments, order, eligibility] = await Promise.all([
      // The badge counts the in-app inbox. An SMS has no "read" to report: it was
      // delivered to a phone, and a row that can never be read would stick there.
      this.prisma.notification.count({
        where: { userId, channel: NotificationChannel.IN_APP, readAt: null },
      }),
      this.prisma.payment.count({
        where: {
          userId,
          purpose: PaymentPurpose.ENTRY_FEE,
          status: { in: [PaymentStatus.CREATED, PaymentStatus.PENDING] },
        },
      }),
      this.prisma.order.findFirst({
        where: { userId, status: 'AWAITING_PAYMENT' },
        orderBy: { dueAt: 'asc' },
        select: { id: true, dueAt: true },
      }),
      this.eligibility.canBid(userId),
    ]);

    const payload: SummaryView = {
      unreadNotifications,
      pendingPayments,
      winnerOrder: order ? { id: order.id, dueAt: order.dueAt.toISOString() } : null,
      canBid: eligibility.ok,
      canBidReason: eligibility.reason,
    };

    return {
      payload,
      etag: weakEtag(
        unreadNotifications,
        pendingPayments,
        order?.id,
        order?.dueAt.getTime(),
        eligibility.ok,
        eligibility.reason,
      ),
    };
  }
}

/**
 * The status a reader should be told, which is not always the stored one: cron closes an
 * auction within a minute of `closesAt`, and in that minute telling anybody it is still
 * open would be a lie they could act on.
 */
export function effectiveStatus(
  auction: Pick<Auction, 'status' | 'closesAt'>,
  now: Date,
): AuctionStatus {
  if (auction.status === 'OPEN' && now >= auction.closesAt) return AuctionStatus.CLOSED;
  return auction.status as AuctionStatus;
}
