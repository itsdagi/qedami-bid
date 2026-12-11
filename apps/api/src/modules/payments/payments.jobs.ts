import { Injectable, OnModuleInit } from '@nestjs/common';
import { JobsService, JobType, type JobHandler, type RecurringTask } from '../jobs';
import {
  PaymentsService,
  RECONCILE_EVERY_SECONDS,
  RECONCILE_KEY,
} from './payments.service';

interface PaymentJobPayload {
  paymentId?: string;
  reason?: string;
}

/**
 * Registers the payment handlers with the runner at startup, so the cron process has
 * them too. Both handlers re-read the payment and use conditional updates, which is
 * what lets the runner retry one safely.
 */
@Injectable()
export class PaymentJobs implements OnModuleInit {
  constructor(
    private readonly jobs: JobsService,
    private readonly payments: PaymentsService,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this.expireHandler());
    this.jobs.register(this.refundHandler());
    this.jobs.registerRecurring(this.reconciler());
  }

  /** Runs at `expiresAt`: verify once more, then expire what was never paid. */
  private expireHandler(): JobHandler<PaymentJobPayload> {
    return {
      type: JobType.PAYMENT_EXPIRE,
      run: async (payload) => {
        await this.payments.expire(requirePaymentId(payload));
      },
    };
  }

  /** Queued by a late payment (B5) and by cancelling an open auction (B4). */
  private refundHandler(): JobHandler<PaymentJobPayload> {
    return {
      type: JobType.PAYMENT_REFUND,
      run: async (payload) => {
        await this.payments.refund(requirePaymentId(payload), payload.reason ?? 'REFUND');
      },
    };
  }

  /** Catches payments whose webhook never arrived. */
  private reconciler(): RecurringTask {
    return {
      key: RECONCILE_KEY,
      everySeconds: RECONCILE_EVERY_SECONDS,
      run: async () => {
        await this.payments.reconcile();
      },
    };
  }
}

function requirePaymentId(payload: PaymentJobPayload): string {
  if (!payload.paymentId) throw new Error('Job payload has no paymentId');
  return payload.paymentId;
}
