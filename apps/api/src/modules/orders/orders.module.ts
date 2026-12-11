import { Module } from '@nestjs/common';
import { PaymentsModule } from '../payments/payments.module';
import { ResultsModule } from '../results/results.module';
import { AdminOrdersController, MeOrdersController, OrdersController } from './orders.controller';
import { OrderJobs } from './orders.jobs';
import { OrdersService } from './orders.service';

/**
 * Winner checkout and fulfilment. The money is `PaymentsModule`'s and the winning rule
 * is `ResultsModule`'s: a fallback winner is found by running the same pure function
 * again, never by reading the old result.
 */
@Module({
  imports: [PaymentsModule, ResultsModule],
  controllers: [MeOrdersController, OrdersController, AdminOrdersController],
  providers: [OrdersService, OrderJobs],
  exports: [OrdersService],
})
export class OrdersModule {}
