import type { PaymentMethod, Provider } from '@qedami/shared';

export interface CheckoutInput {
  txRef: string;
  amountSantim: number;
  phone: string;
  fullName: string;
  description: string;
  returnUrl: string;
  callbackUrl: string;
  method?: PaymentMethod;
}

export interface CheckoutResult {
  checkoutUrl: string;
  providerTxId?: string;
}

/** What the provider's own records say. The only thing we believe about money. */
export interface VerifyResult {
  status: 'PAID' | 'PENDING' | 'FAILED';
  amountSantim?: number;
  providerTxId?: string;
  paidAt?: Date;
  payerPhone?: string;
}

export interface RefundInput {
  txRef: string;
  amountSantim: number;
  reason: string;
}

/**
 * One wallet gateway. An abstract class rather than a bare interface so Nest can
 * inject it, and so a provider that cannot do something (Chapa cannot refund) simply
 * leaves the optional method out.
 *
 * Nothing outside this folder knows which provider is in use, and no caller trusts a
 * webhook: a callback only ever says "ask again", and `verify` is the answer.
 */
export abstract class PaymentProvider {
  abstract readonly code: Provider;

  abstract createCheckout(input: CheckoutInput): Promise<CheckoutResult>;

  abstract verify(txRef: string): Promise<VerifyResult>;

  /**
   * Read our reference out of a callback, proving it came from the provider.
   * Throws `WebhookSignatureError` when the signature does not match the bytes.
   */
  abstract extractWebhookTxRef(headers: Record<string, string>, rawBody: Buffer): string;

  /** Only where the provider has a refund API; otherwise an admin refunds by hand. */
  refund?(input: RefundInput): Promise<{ refundRef: string }>;
}

/** A callback whose signature does not match its bytes. The controller answers 401. */
export class WebhookSignatureError extends Error {
  constructor(message = 'Webhook signature does not match the request body') {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

/** The provider refused us or could not be reached. The controller answers 502. */
export class PaymentProviderError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'PaymentProviderError';
  }
}
