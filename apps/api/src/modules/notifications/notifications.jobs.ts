import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { BidStatus, OrderStatus } from '@qedami/shared';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { JobsService, JobType, type JobHandler } from '../jobs';
import { NotificationsService } from './notifications.service';

interface SendPayload {
  notificationId?: string;
}

interface AuctionPayload {
  auctionId?: string;
}

interface ReminderPayload {
  orderId?: string;
  hoursBefore?: number;
}

/**
 * The three queued jobs this section owns: one message to the gateway, the hour's
 * warning before an auction closes, and the reminders B9 queued for a winner who has
 * not paid yet.
 */
@Injectable()
export class NotificationJobs implements OnModuleInit {
  private readonly logger = new Logger(NotificationJobs.name);

  constructor(
    private readonly jobs: JobsService,
    private readonly notifications: NotificationsService,
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this.sendHandler());
    this.jobs.register(this.closingSoonHandler());
    this.jobs.register(this.reminderHandler());
  }

  /** Hand one message to the gateway. A failure here is a retry, nothing more. */
  private sendHandler(): JobHandler<SendPayload> {
    return {
      type: JobType.NOTIFICATION_SEND,
      run: async (payload, context) => {
        if (!payload.notificationId) throw new Error('Job payload has no notificationId');
        await this.notifications.send(payload.notificationId, context.attempt);
      },
    };
  }

  /**
   * An hour before close, to everyone holding a confirmed bid. Unpaid bids are left
   * out: nothing was staked, so there is nothing to lose track of.
   */
  private closingSoonHandler(): JobHandler<AuctionPayload> {
    return {
      type: JobType.AUCTION_CLOSING_SOON,
      run: async (payload) => {
        if (!payload.auctionId) throw new Error('Job payload has no auctionId');

        const auction = await this.prisma.auction.findUnique({
          where: { id: payload.auctionId },
          select: { id: true, status: true, titleEn: true, titleAm: true },
        });
        if (!auction || auction.status !== 'OPEN') return;

        const bidders = await this.prisma.bid.findMany({
          where: { auctionId: auction.id, status: BidStatus.CONFIRMED },
          distinct: ['userId'],
          select: { userId: true },
        });

        const sent = await this.notifications.notifyMany(
          bidders.map((bid) => bid.userId),
          'AUCTION_CLOSING_SOON',
          { title: auction.titleEn, titleAm: auction.titleAm },
        );
        this.logger.log(`Closing-soon notice for ${auction.titleEn}: ${sent} bidders`);
      },
    };
  }

  /** B9 queued these at `dueAt − 24 h` and `dueAt − 2 h`; a paid order needs neither. */
  private reminderHandler(): JobHandler<ReminderPayload> {
    return {
      type: JobType.ORDER_REMINDER,
      run: async (payload) => {
        if (!payload.orderId) throw new Error('Job payload has no orderId');

        const order = await this.prisma.order.findUnique({
          where: { id: payload.orderId },
          select: {
            userId: true,
            status: true,
            auction: { select: { titleEn: true, titleAm: true } },
          },
        });
        if (!order || order.status !== OrderStatus.AWAITING_PAYMENT) return;

        await this.notifications.notify(order.userId, 'WINNER_REMINDER', {
          title: order.auction.titleEn,
          titleAm: order.auction.titleAm,
          hours: payload.hoursBefore ?? this.config.get('WINNER_PAYMENT_HOURS'),
        });
      },
    };
  }
}
