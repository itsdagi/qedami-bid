import { randomUUID } from 'node:crypto';
import type { Order, OrderStatus } from '@prisma/client';
import { PrismaService } from '../../src/infra/prisma.service';
import { createAuctionRow } from './auctions';

/**
 * A winner order. B9 builds the real checkout; until then an order can be written
 * straight to the database, because `bidId` carries no foreign key.
 */
export async function createOrder(
  prisma: PrismaService,
  userId: string,
  status: OrderStatus = 'AWAITING_PAYMENT',
): Promise<Order> {
  const closesAt = new Date(Date.now() - 60 * 60 * 1000);
  const auction = await createAuctionRow(prisma, {
    status: 'RESULTED',
    startsAt: new Date(closesAt.getTime() - 24 * 60 * 60 * 1000),
    closesAt,
    resultsAt: new Date(closesAt.getTime() + 15 * 60 * 1000),
  });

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
