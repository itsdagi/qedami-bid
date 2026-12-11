import { Module } from '@nestjs/common';
import {
  AdminAuditController,
  AdminMetricsController,
  AdminStaffController,
  AdminUsersController,
} from './admin.controller';
import { AdminUsersService } from './admin-users.service';
import { AuditLogsService } from './audit-logs.service';
import { MetricsService } from './metrics.service';

/**
 * The parts of the admin API that belong to no one section: the dashboard, accounts,
 * staff and the audit log. Everything else lives beside what it administers — auctions
 * in `AuctionsModule`, the refunds queue in `PaymentsModule`, fulfilment in
 * `OrdersModule` — so a rule and its staff route stay in the same file.
 */
@Module({
  controllers: [
    AdminMetricsController,
    AdminUsersController,
    AdminStaffController,
    AdminAuditController,
  ],
  providers: [MetricsService, AdminUsersService, AuditLogsService],
  exports: [MetricsService, AdminUsersService, AuditLogsService],
})
export class AdminModule {}
