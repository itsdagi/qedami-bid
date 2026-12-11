import { Injectable, Logger } from '@nestjs/common';
import { Provider } from '@qedami/shared';
import { AppConfigService } from '../../../config';
import { API_PREFIX } from '../../../common/api.constants';
import {
  PaymentProvider,
  type CheckoutInput,
  type CheckoutResult,
  type RefundInput,
  type VerifyResult,
} from './payment-provider';

/**
 * The development and test wallet. `createCheckout` points at our own `/mock-pay`
 * page, whose Pay and Fail buttons do what a real provider's callback would.
 *
 * Results live in memory, so a test sets one and the next `verify` returns it. The
 * environment schema refuses to enable this provider in production.
 */
@Injectable()
export class MockProvider extends PaymentProvider {
  readonly code = Provider.MOCK;

  private readonly logger = new Logger(MockProvider.name);
  private readonly results = new Map<string, VerifyResult>();
  private refundCount = 0;

  constructor(private readonly config: AppConfigService) {
    super();
  }

  async createCheckout(input: CheckoutInput): Promise<CheckoutResult> {
    const base = this.config.get('API_URL').replace(/\/+$/, '');
    return {
      checkoutUrl: `${base}/${API_PREFIX}/mock-pay/${encodeURIComponent(input.txRef)}`,
      providerTxId: `mock-${input.txRef}`,
    };
  }

  /** Unknown references are "still waiting", exactly as a real provider reports them. */
  async verify(txRef: string): Promise<VerifyResult> {
    return this.results.get(txRef) ?? { status: 'PENDING' };
  }

  /**
   * The mock gateway signs nothing: a callback is believed only as far as the `tx_ref`
   * it names, and `verify` decides the rest. The signed path is Chapa's.
   */
  extractWebhookTxRef(_headers: Record<string, string>, rawBody: Buffer): string {
    const body = JSON.parse(rawBody.toString('utf8') || '{}') as { tx_ref?: string };
    if (!body.tx_ref) throw new Error('Callback body has no tx_ref');
    return body.tx_ref;
  }

  async refund(input: RefundInput): Promise<{ refundRef: string }> {
    this.refundCount += 1;
    this.logger.log(`Mock refund for ${input.txRef}: ${input.reason}`);
    return { refundRef: `mock-refund-${this.refundCount}` };
  }

  // --- test and development controls ----------------------------------------

  /** Decide what the next `verify` of this reference says. */
  setResult(txRef: string, result: Partial<VerifyResult> & { status: VerifyResult['status'] }) {
    this.results.set(txRef, result);
  }

  /** Mark a reference paid, the way the mock pay page's Pay button does. */
  markPaid(txRef: string, options: { amountSantim: number; paidAt: Date; payerPhone?: string }) {
    this.setResult(txRef, {
      status: 'PAID',
      amountSantim: options.amountSantim,
      providerTxId: `mock-${txRef}`,
      paidAt: options.paidAt,
      payerPhone: options.payerPhone,
    });
  }

  markFailed(txRef: string): void {
    this.setResult(txRef, { status: 'FAILED' });
  }

  clear(): void {
    this.results.clear();
  }
}
