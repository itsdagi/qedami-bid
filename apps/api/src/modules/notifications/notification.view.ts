import type { Notification } from '@prisma/client';
import type { NotificationChannel, NotificationStatus } from '@qedami/shared';

/**
 * One notification as the app sees it. The text is rendered on the way out rather than
 * stored, so a user who switches to English reads their history in English; `template`
 * and `data` travel with it for a client that would rather lay it out itself.
 */
export interface NotificationView {
  id: string;
  template: string;
  channel: NotificationChannel;
  status: NotificationStatus;
  text: string;
  data: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

export function toNotificationView(row: Notification, text: string): NotificationView {
  return {
    id: row.id,
    template: row.template,
    channel: row.channel as NotificationChannel,
    status: row.status as NotificationStatus,
    text,
    data: (row.data ?? {}) as Record<string, unknown>,
    readAt: row.readAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
