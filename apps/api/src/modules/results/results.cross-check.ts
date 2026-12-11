import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../infra/prisma.service';

export interface CrossCheckRow {
  amountSantim: number;
  bidId: string;
}

/**
 * The winning amount, worked out by Postgres instead of by `computeResult`: the lowest
 * amount with exactly one confirmed bid.
 *
 * Two independent answers to the same question, compared before anything is published.
 * A bug in either one shows up as a disagreement rather than as a wrong winner.
 */
export async function crossCheckWinner(
  client: PrismaService | Prisma.TransactionClient,
  auctionId: string,
): Promise<CrossCheckRow | null> {
  const rows = await client.$queryRaw<{ amountSantim: number; bidId: string }[]>`
    SELECT "amountSantim", MIN(id::text) AS "bidId"
    FROM "Bid"
    WHERE "auctionId" = ${auctionId}::uuid AND status = 'CONFIRMED'
    GROUP BY "amountSantim"
    HAVING COUNT(*) = 1
    ORDER BY "amountSantim" ASC
    LIMIT 1
  `;

  const row = rows[0];
  // `amountSantim` is an int4 column, but a raw query can hand back a string.
  return row ? { amountSantim: Number(row.amountSantim), bidId: row.bidId } : null;
}
