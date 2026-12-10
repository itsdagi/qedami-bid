import { randomUUID } from 'node:crypto';
import type { Order, OrderStatus } from '@prisma/client';
import { PrismaService } from '../../src/infra/prisma.service';

/**
 * Minimal rows for the winner-order checks B3 needs. B4 and B9 build the real
 * auction and order flows; until then an order can be written straight to the
 * database, because `bidId` and `createdById` carry no foreign key.
 */
export async function createAuction(prisma: PrismaService) {
  const closesAt = new Date(Date.now() - 60 * 60 * 1000);

  return prisma.auction.create({
    data: {
      slug: `test-auction-${randomUUID()}`,
      titleAm: 'የፈተና ጨረታ',
      titleEn: 'Test auction',
      descriptionAm: 'መግለጫ',
      descriptionEn: 'Description',
      images: [],
      retailValueSantim: 1_500_000,
      maxBidSantim: 10_000,
      entryFeeSantim: 2_000,
      startsAt: new Date(closesAt.getTime() - 24 * 60 * 60 * 1000),
      closesAt,
      resultsAt: new Date(closesAt.getTime() + 15 * 60 * 1000),
      status: 'RESULTED',
      createdById: randomUUID(),
    },
  });
}

export async function createOrder(
  prisma: PrismaService,
  userId: string,
  status: OrderStatus = 'AWAITING_PAYMENT',
): Promise<Order> {
  const auction = await createAuction(prisma);

  return prisma.order.create({
    data: {
      auctionId: auction.id,
      userId,
      bidId: randomUUID(),
      itemSantim: 1_500_000,
      deliveryFeeSantim: 0,
      totalSantim: 1_500_000,
      status,
      dueAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
    },
  });
}
