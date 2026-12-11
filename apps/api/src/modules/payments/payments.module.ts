import { Module } from '@nestjs/common';
import { AdminPaymentsController, AdminRefundsController } from './admin-payments.controller';
import { MockPayController, mockPayControllers } from './mock-pay.controller';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PaymentVerificationService } from './payment-verification.service';
import { PaymentJobs } from './payments.jobs';
import { ChapaProvider } from './providers/chapa.provider';
import { MockProvider } from './providers/mock.provider';
import { ProviderRegistry } from './providers/provider-registry.service';

/**
 * Payments. Every wallet sits behind `PaymentProvider`, and the only route that can
 * make a payment `PAID` is the verify call — never a callback on its own.
 *
 * `PaymentJobs` registers `payment.expire`, `payment.refund` and the reconciler with
 * the global jobs module as this module starts. B4 already queues `payment.refund`
 * when an open auction is cancelled; this is the section that runs it.
 */
@Module({
  controllers: [
    PaymentsController,
    AdminPaymentsController,
    AdminRefundsController,
    ...mockPayControllers(process.env.NODE_ENV),
  ],
  providers: [
    MockProvider,
    ChapaProvider,
    ProviderRegistry,
    PaymentVerificationService,
    PaymentsService,
    PaymentJobs,
  ],
  exports: [PaymentsService, PaymentVerificationService, ProviderRegistry, MockProvider],
})
export class PaymentsModule {
  /** The mock wallet's page must never be reachable on the live site. */
  static get devRoutesEnabled(): boolean {
    return mockPayControllers(process.env.NODE_ENV).includes(MockPayController);
  }
}
