import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type Notification } from '@prisma/client';
import {
  maskPhone,
  NotificationChannel,
  NotificationStatus,
  type Language,
} from '@qedami/shared';
import { Clock } from '../../common/clock';
import { ApiError } from '../../common/errors/api-error';
import { activeExclusionWhere } from '../../common/exclusion-window';
import { buildPage, pageSize, type Page } from '../../common/pagination';
import { PrismaService } from '../../infra/prisma.service';
import { JobsService, JobType } from '../jobs';
import { SmsProvider } from './sms/sms-provider';
import { nextSendableAt } from './quiet-hours';
import {
  renderForChannel,
  TEMPLATES,
  type TemplateData,
  type TemplateName,
} from './templates';
import { toNotificationView, type NotificationView } from './notification.view';

/** Three tries at the gateway, then the message is marked `FAILED` and left alone. */
export const SEND_MAX_ATTEMPTS = 3;

export interface NotifyOptions {
  /** Narrow the delivery to fewer channels than the template's own. */
  channels?: NotificationChannel[];
}

export interface QueuedNotification {
  id: string;
  channel: NotificationChannel;
  status: NotificationStatus;
  /** When an SMS held by quiet hours will be tried. */
  sendAt: string | null;
}

/**
 * One call puts a message in front of a user: `notify(userId, template, data)`.
 *
 * What it does *not* do is talk to the SMS gateway. It writes a `Notification` row and
 * queues a `notification.send` job, which is what keeps a gateway outage from failing
 * the payment webhook that caused the message. An in-app row needs no job at all —
 * being written *is* the delivery, which is why a result published at 23:00 is on the
 * user's screen at once while the SMS waits for 07:00.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly sms: SmsProvider,
    private readonly clock: Clock,
  ) {}

  // --- sending --------------------------------------------------------------

  async notify<N extends TemplateName>(
    userId: string,
    template: N,
    data: TemplateData<N>,
    options: NotifyOptions = {},
  ): Promise<QueuedNotification[]> {
    const spec = TEMPLATES[template];

    // An OTP must never become a row in a queue: the code would be stored in `data`
    // and could be read later. B2 sends those inside the request, and so does the
    // notice to a number the account is leaving.
    if (spec.immediate) {
      throw new Error(`${template} is sent inside the request, never queued`);
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, phone: true, language: true, status: true },
    });

    // A closed account is told nothing; there is nobody left to tell.
    if (!user || user.status === 'CLOSED') return [];

    if (spec.invitesBidding && (await this.isExcluded(userId))) {
      this.logger.log(`${template} withheld from an excluded user`);
      return [];
    }

    const channels = options.channels ?? spec.channels;
    const queued: QueuedNotification[] = [];

    for (const channel of channels) {
      queued.push(await this.queueOne(user.id, template, data, channel));
    }

    return queued;
  }

  /** The same message to a whole list — `RESULTS_OUT` to everyone who took part. */
  async notifyMany<N extends TemplateName>(
    userIds: string[],
    template: N,
    data: TemplateData<N>,
    options: NotifyOptions = {},
  ): Promise<number> {
    let sent = 0;

    for (const userId of new Set(userIds)) {
      const queued = await this.notify(userId, template, data, options);
      if (queued.length > 0) sent += 1;
    }

    return sent;
  }

  /**
   * The `notification.send` job: hand one SMS to the gateway. Throwing is how the job
   * retries; on the last attempt the row is marked `FAILED` so the user's history is
   * honest about it, and the error is rethrown so the job says so too.
   */
  async send(notificationId: string, attempt = 1): Promise<void> {
    const row = await this.prisma.notification.findUnique({ where: { id: notificationId } });
    if (!row) return;
    if (row.status === NotificationStatus.SENT) return;

    const user = await this.prisma.user.findUnique({
      where: { id: row.userId },
      select: { phone: true, language: true, status: true },
    });
    if (!user || user.status === 'CLOSED') return;

    const text = this.render(row, user.language);

    try {
      await this.sms.send(user.phone, text);
    } catch (error) {
      if (attempt >= SEND_MAX_ATTEMPTS) {
        await this.prisma.notification.update({
          where: { id: row.id },
          data: { status: NotificationStatus.FAILED },
        });
        this.logger.error(
          { err: error },
          `Gave up on ${row.template} to ${maskPhone(user.phone)} after ${attempt} attempts`,
        );
      }
      throw error;
    }

    await this.prisma.notification.update({
      where: { id: row.id },
      data: { status: NotificationStatus.SENT, sentAt: this.clock.now() },
    });
    this.logger.log(`Sent ${row.template} to ${maskPhone(user.phone)}`);
  }

  // --- reading --------------------------------------------------------------

  async list(userId: string, cursor?: string, limit?: number): Promise<Page<NotificationView>> {
    const take = pageSize(limit);

    const [rows, language] = await Promise.all([
      this.prisma.notification.findMany({
        where: { userId, channel: NotificationChannel.IN_APP },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: take + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
      this.languageOf(userId),
    ]);

    const page = buildPage(rows, take);
    return {
      data: page.data.map((row) => toNotificationView(row, this.render(row, language))),
      meta: page.meta,
    };
  }

  async unreadCount(userId: string): Promise<{ unread: number }> {
    const unread = await this.prisma.notification.count({
      where: { userId, channel: NotificationChannel.IN_APP, readAt: null },
    });
    return { unread };
  }

  /** Marking a message read is idempotent: the first time stands. */
  async markRead(userId: string, id: string): Promise<NotificationView> {
    const row = await this.prisma.notification.findUnique({ where: { id } });
    // Somebody else's notification must not even reveal that it exists.
    if (!row || row.userId !== userId) throw ApiError.notFound('Notification');

    const updated =
      row.readAt === null
        ? await this.prisma.notification.update({
            where: { id },
            data: { readAt: this.clock.now() },
          })
        : row;

    return toNotificationView(updated, this.render(updated, await this.languageOf(userId)));
  }

  async markAllRead(userId: string): Promise<{ read: number }> {
    const result = await this.prisma.notification.updateMany({
      where: { userId, channel: NotificationChannel.IN_APP, readAt: null },
      data: { readAt: this.clock.now() },
    });
    return { read: result.count };
  }

  // --- internals ------------------------------------------------------------

  private async queueOne<N extends TemplateName>(
    userId: string,
    template: N,
    data: TemplateData<N>,
    channel: NotificationChannel,
  ): Promise<QueuedNotification> {
    const now = this.clock.now();
    const spec = TEMPLATES[template];
    const inApp = channel === NotificationChannel.IN_APP;

    const row = await this.prisma.notification.create({
      data: {
        userId,
        channel,
        template,
        data: (data ?? {}) as Prisma.InputJsonValue,
        // Writing an in-app row is the delivery; an SMS is only promised so far.
        status: inApp ? NotificationStatus.SENT : NotificationStatus.QUEUED,
        sentAt: inApp ? now : null,
      },
    });

    if (inApp) {
      return { id: row.id, channel, status: NotificationStatus.SENT, sendAt: null };
    }

    const runAt = spec.urgent ? now : nextSendableAt(now);
    await this.jobs.enqueue(
      JobType.NOTIFICATION_SEND,
      { notificationId: row.id },
      { runAt, maxAttempts: SEND_MAX_ATTEMPTS, uniqueKey: `${JobType.NOTIFICATION_SEND}:${row.id}` },
    );

    return {
      id: row.id,
      channel,
      status: NotificationStatus.QUEUED,
      sendAt: runAt.toISOString(),
    };
  }

  /** Rendered now, in the language the user reads now — not the one they read then. */
  private render(
    row: Pick<Notification, 'template' | 'data' | 'channel'>,
    language: string | null,
  ): string {
    const channel =
      row.channel === NotificationChannel.SMS
        ? NotificationChannel.SMS
        : NotificationChannel.IN_APP;

    try {
      return renderForChannel(
        language,
        row.template as TemplateName,
        row.data as TemplateData<TemplateName>,
        channel,
      );
    } catch (error) {
      // An unknown template or missing field must not break the whole list.
      this.logger.error({ err: error }, `Could not render ${row.template}`);
      return '';
    }
  }

  private async languageOf(userId: string): Promise<Language | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { language: true },
    });
    return (user?.language as Language | undefined) ?? null;
  }

  private async isExcluded(userId: string): Promise<boolean> {
    const count = await this.prisma.selfExclusion.count({
      where: activeExclusionWhere(userId, this.clock.now()),
    });
    return count > 0;
  }
}
