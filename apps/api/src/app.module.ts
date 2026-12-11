import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { ConfigModule, AppConfigService } from './config';
import { CommonModule } from './common/common.module';
import { RequestIdMiddleware } from './common/middleware/request-id.middleware';
import { buildLoggerOptions } from './common/logger.config';
import { InfraModule } from './infra/infra.module';
import { HealthModule } from './modules/health/health.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { AuctionsModule } from './modules/auctions/auctions.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { BidsModule } from './modules/bids/bids.module';
import { ResultsModule } from './modules/results/results.module';
import { LiveModule } from './modules/live/live.module';
import { OrdersModule } from './modules/orders/orders.module';
import { LimitsModule } from './modules/limits/limits.module';
import { AuditModule } from './modules/audit/audit.module';
import { AdminModule } from './modules/admin/admin.module';
import { NotificationsModule } from './modules/notifications/notifications.module';

@Module({
  imports: [
    ConfigModule,
    LoggerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [AppConfigService],
      useFactory: (config: AppConfigService) => buildLoggerOptions(config),
    }),
    CommonModule,
    InfraModule,
    AuditModule,
    NotificationsModule,
    AuthModule,
    UsersModule,
    JobsModule,
    AuctionsModule,
    LiveModule,
    LimitsModule,
    PaymentsModule,
    BidsModule,
    ResultsModule,
    OrdersModule,
    AdminModule,
    HealthModule,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Express 5 (Nest 11) parses paths with path-to-regexp v8: a bare '*' is rejected
    // and auto-converted with a warning, so spell the catch-all out. The braces make the
    // segment optional, so the prefix root itself is covered too.
    consumer.apply(RequestIdMiddleware).forRoutes('{*path}');
  }
}
