import { createHmac, randomUUID } from 'node:crypto';
import type { Bid, Payment, PaymentStatus, Provider } from '@prisma/client';
import { PrismaService } from '../../src/infra/prisma.service';
import { newTxRef } from '../../src/modules/payments/payments.service';

const MINUTE = 60 * 1000;

export interface PaymentRowOptions {
  userId: string;
  auctionId: string;
  amountsSantim?: number[];
  /** Total charged. Defaults to `entryFeeSantim × amounts`. */
  amountSantim?: number;
  entryFeeSantim?: number;
  provider?: Provider;
  status?: PaymentStatus;
  expiresAt?: Date;
  createdAt?: Date;
  txRef?: string;
}

/**
 * A payment waiting to be paid, with its pending bids — the state
 * `createEntryFeePayment` leaves behind once the provider has answered.
 */
export async function createPendingPayment(
  prisma: PrismaService,
  options: PaymentRowOptions,
): Promise<Payment & { bids: Bid[] }> {
  const amounts = options.amountsSantim ?? [137];
  const fee = options.entryFeeSantim ?? 2_000;
  const txRef = options.txRef ?? newTxRef();

  return prisma.payment.create({
    data: {
      userId: options.userId,
      purpose: 'ENTRY_FEE',
      provider: options.provider ?? 'MOCK',
      amountSantim: options.amountSantim ?? fee * amounts.length,
      status: options.status ?? 'PENDING',
      txRef,
      checkoutUrl: `http://localhost:4001/api/v1/mock-pay/${txRef}`,
      expiresAt: options.expiresAt ?? new Date(Date.now() + 15 * MINUTE),
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
      bids: {
        create: amounts.map((amountSantim) => ({
          auctionId: options.auctionId,
          userId: options.userId,
          amountSantim,
        })),
      },
    },
    include: { bids: true },
  });
}

/** A user row with no session, for tests that only need an owner for a payment. */
export async function createBidder(
  prisma: PrismaService,
  overrides: { phone?: string; fullName?: string } = {},
): Promise<{ id: string; phone: string; fullName: string }> {
  const phone = overrides.phone ?? `+2519${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

  const user = await prisma.user.create({
    data: {
      phone,
      phoneVerifiedAt: new Date(),
      fullName: overrides.fullName ?? 'Test Bidder',
      passwordHash: `test-${randomUUID()}`,
      dateOfBirth: new Date('1995-06-20'),
      termsVersion: process.env.TERMS_VERSION ?? '2026-12-01',
      termsAcceptedAt: new Date(),
    },
    select: { id: true, phone: true, fullName: true },
  });

  return user;
}

/** The body and signature header a genuine Chapa callback would carry. */
export function chapaCallback(
  txRef: string,
  secret = process.env.CHAPA_WEBHOOK_SECRET ?? '',
  body: Record<string, unknown> = {},
): { raw: string; signature: string } {
  const raw = JSON.stringify({ event: 'charge.success', status: 'success', tx_ref: txRef, ...body });
  return { raw, signature: createHmac('sha256', secret).update(raw).digest('hex') };
}
