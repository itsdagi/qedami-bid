import { Injectable, OnModuleInit } from '@nestjs/common';
import { JobsService, JobType, type JobHandler } from '../jobs';
import { OrdersService } from './orders.service';

interface OrderJobPayload {
  orderId?: string;
}

/**
 * Registers `order.expire` with the runner. `order.reminder` is queued here too but
 * run by B11, so those rows wait rather than failing.
 */
@Injectable()
export class OrderJobs implements OnModuleInit {
  constructor(
    private readonly jobs: JobsService,
    private readonly orders: OrdersService,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this.expireHandler());
  }

  private expireHandler(): JobHandler<OrderJobPayload> {
    return {
      type: JobType.ORDER_EXPIRE,
      run: async (payload) => {
        if (!payload.orderId) throw new Error('Job payload has no orderId');
        await this.orders.expire(payload.orderId);
      },
    };
  }
}
