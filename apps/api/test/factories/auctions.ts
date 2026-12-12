import { randomUUID } from 'node:crypto';
import type { Auction, AuctionStatus, Bid, Payment, Prisma } from '@prisma/client';
import { PrismaService } from '../../src/infra/prisma.service';

const HOUR = 60 * 60 * 1000;

export interface AuctionOverrides extends Partial<Prisma.AuctionUncheckedCreateInput> {
  status?: AuctionStatus;
}

/**
 * An auction row written straight to the database, bypassing the publish checks so a
 * test can start from any status or time. `createdById` carries no foreign key, so no
 * admin user is needed.
 */
export async function createAuctionRow(
  prisma: PrismaService,
  overrides: AuctionOverrides = {},
): Promise<Auction> {
  const startsAt = new Date(Date.now() + 24 * HOUR);

  return prisma.auction.create({
    data: {
      slug: `auction-${randomUUID()}`,
      titleAm: 'ሳምሱንግ A55',
      titleEn: 'Samsung A55',
      descriptionAm: 'መግለጫ',
      descriptionEn: 'Description',
      images: ['auctions/202612/test.jpg'],
      retailValueSantim: 2_500_000,
      minBidSantim: 1,
      maxBidSantim: 10_000,
      bidStepSantim: 1,
      entryFeeSantim: 2_000,
      deliveryFeeSantim: 0,
      startsAt,
      closesAt: new Date(startsAt.getTime() + 48 * HOUR),
      resultsAt: new Date(startsAt.getTime() + 49 * HOUR),
      createdById: randomUUID(),
      ...overrides,
    },
  });
}

/** Open now and closing in an hour — the state most bidding tests want. */
export async function createOpenAuction(
  prisma: PrismaService,
  overrides: AuctionOverrides = {},
): Promise<Auction> {
  const startsAt = new Date(Date.now() - HOUR);

  return createAuctionRow(prisma, {
    status: 'OPEN',
    startsAt,
    closesAt: new Date(Date.now() + HOUR),
    resultsAt: new Date(Date.now() + 2 * HOUR),
    ...overrides,
  });
}

/**
 * A paid entry fee and the confirmed bid it bought. B5 and B6 build the real flow;
 * B4 needs the rows to prove a cancelled auction refunds everyone.
 */
export async function createPaidBid(
  prisma: PrismaService,
  options: {
    auctionId: string;
    userId: string;
    amountSantim?: number;
    entryFeeSantim?: number;
    /** The wallet number the provider reported. B13's shared-payer signal reads it. */
    payerPhone?: string;
  },
): Promise<{ payment: Payment; bid: Bid }> {
  const now = new Date();

  const payment = await prisma.payment.create({
    data: {
      userId: options.userId,
      purpose: 'ENTRY_FEE',
      provider: 'MOCK',
      amountSantim: options.entryFeeSantim ?? 2_000,
      status: 'PAID',
      txRef: `test-${randomUUID()}`,
      ...(options.payerPhone ? { payerPhone: options.payerPhone } : {}),
      paidAt: now,
      expiresAt: new Date(now.getTime() + HOUR),
    },
  });

  const bid = await prisma.bid.create({
    data: {
      auctionId: options.auctionId,
      userId: options.userId,
      amountSantim: options.amountSantim ?? 137,
      status: 'CONFIRMED',
      paymentId: payment.id,
      confirmedAt: now,
    },
  });

  return { payment, bid };
}
