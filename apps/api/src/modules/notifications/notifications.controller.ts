import { Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CursorPageQuery, type Page } from '../../common/pagination';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { NotificationsService } from './notifications.service';
import type { NotificationView } from './notification.view';

/**
 * The in-app inbox. SMS rows are not listed here: a message that went to the phone is
 * already on the phone, and the history of what was texted is an admin concern (B12).
 *
 * `GET /me/summary` (B8) carries the unread count for the header badge, so the app
 * polls that rather than this.
 */
@ApiTags('notifications')
@Controller('me/notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Your notifications, newest first' })
  list(
    @CurrentUser('id') userId: string,
    @Query() query: CursorPageQuery,
  ): Promise<Page<NotificationView>> {
    return this.notifications.list(userId, query.cursor, query.limit);
  }

  @Get('unread-count')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'How many you have not read' })
  unreadCount(@CurrentUser('id') userId: string): Promise<{ unread: number }> {
    return this.notifications.unreadCount(userId);
  }

  @Post('read-all')
  // Marking messages read creates nothing.
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark every notification read' })
  readAll(@CurrentUser('id') userId: string): Promise<{ read: number }> {
    return this.notifications.markAllRead(userId);
  }

  @Post(':id/read')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark one notification read' })
  read(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<NotificationView> {
    return this.notifications.markRead(userId, id);
  }
}
