import type { Bid, Payment } from '@prisma/client';

export interface PaymentBidView {
  id: string;
  amountSantim: number;
  status: string;
}

/** What the owner polls while a checkout is open. Carries no provider secrets. */
export interface PaymentView {
  id: string;
  status: string;
  purpose: string;
  amountSantim: number;
  provider: string;
  checkoutUrl: string | null;
  expiresAt: string;
  paidAt: string | null;
  failureReason: string | null;
  bids: PaymentBidView[];
}

export function toPaymentView(payment: Payment & { bids: Bid[] }): PaymentView {
  return {
    id: payment.id,
    status: payment.status,
    purpose: payment.purpose,
    amountSantim: payment.amountSantim,
    provider: payment.provider,
    checkoutUrl: payment.checkoutUrl,
    expiresAt: payment.expiresAt.toISOString(),
    paidAt: payment.paidAt?.toISOString() ?? null,
    failureReason: payment.failureReason,
    bids: [...payment.bids]
      .sort((a, b) => a.amountSantim - b.amountSantim)
      .map((bid) => ({ id: bid.id, amountSantim: bid.amountSantim, status: bid.status })),
  };
}

/** The 201 answer B6 returns when a checkout has just been created. */
export interface CheckoutView {
  paymentId: string;
  checkoutUrl: string;
  expiresAt: string;
  totalSantim: number;
  bids: PaymentBidView[];
}

export function toCheckoutView(payment: Payment & { bids: Bid[] }): CheckoutView {
  const view = toPaymentView(payment);
  return {
    paymentId: view.id,
    checkoutUrl: view.checkoutUrl ?? '',
    expiresAt: view.expiresAt,
    totalSantim: view.amountSantim,
    bids: view.bids,
  };
}
