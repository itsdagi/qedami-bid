import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type Bid } from '@prisma/client';
import { BidFeedback } from '@qedami/shared';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';

/** The two numbers every viewer sees, plus the version a poller checks. */
export interface LiveCounters {
  totalConfirmedBids: number;
  participantCount: number;
  version: number;
}

export const EMPTY_COUNTERS: LiveCounters = {
  totalConfirmedBids: 0,
  participantCount: 0,
  version: 0,
};

type Tx = Prisma.TransactionClient;
type Client = PrismaService | Tx;

/**
 * `AuctionAmount` and `AuctionStats`: the only two tables that are kept in step with
 * the bids as they are confirmed, rather than computed on demand.
 *
 * They exist so a page that polls every ten seconds costs two indexed reads instead of
 * a `GROUP BY` over every bid in the auction. They are written inside the transaction
 * that confirms a bid (B5), which is what makes them exact: the `ON CONFLICT` upsert
 * takes a row lock per amount, so two confirmations of the same amount cannot race.
 *
 * Nothing authoritative is ever read from here. B7 recomputes the winner from `Bid` and
 * uses these tables only as a cross-check, and `rebuild` can rewrite them from `Bid` at
 * any time.
 */
@Injectable()
export class LiveCountersService {
  private readonly logger = new Logger(LiveCountersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  /**
   * Add (`sign` 1) or take back (`sign` -1) a set of bids that have just changed
   * whether they count. Called from the confirming transaction, never on its own.
   */
  async apply(
    tx: Tx,
    auctionId: string,
    userId: string,
    bids: Pick<Bid, 'amountSantim'>[],
    sign: 1 | -1,
  ): Promise<void> {
    if (bids.length === 0) return;

    for (const bid of bids) {
      await tx.$executeRaw`
        INSERT INTO "AuctionAmount" ("auctionId", "amountSantim", "confirmedCount")
        VALUES (${auctionId}::uuid, ${bid.amountSantim}, GREATEST(0, ${sign}))
        ON CONFLICT ("auctionId", "amountSantim")
        DO UPDATE SET "confirmedCount" = GREATEST(0, "AuctionAmount"."confirmedCount" + ${sign})
      `;
    }

    // One more participant only when this is the user's first confirmed bid here, and
    // one fewer when it was their last.
    const stillConfirmed = await tx.bid.count({
      where: { auctionId, userId, status: 'CONFIRMED' },
    });
    const participantDelta =
      sign === 1 ? (stillConfirmed === bids.length ? 1 : 0) : stillConfirmed === 0 ? -1 : 0;

    await this.bumpStats(tx, auctionId, sign * bids.length, participantDelta);
  }

  /**
   * Recompute both tables from `Bid` in one transaction. Runs from the admin button and
   * in tests; it is the answer to "are the counters still right?".
   */
  async rebuild(auctionId: string): Promise<LiveCounters> {
    const now = this.clock.now();

    return this.prisma.$transaction(async (tx) => {
      const confirmed = await tx.bid.findMany({
        where: { auctionId, status: 'CONFIRMED' },
        select: { userId: true, amountSantim: true },
      });

      const counts = new Map<number, number>();
      for (const bid of confirmed) {
        counts.set(bid.amountSantim, (counts.get(bid.amountSantim) ?? 0) + 1);
      }

      await tx.auctionAmount.deleteMany({ where: { auctionId } });
      if (counts.size > 0) {
        await tx.auctionAmount.createMany({
          data: [...counts.entries()].map(([amountSantim, confirmedCount]) => ({
            auctionId,
            amountSantim,
            confirmedCount,
          })),
        });
      }

      const totals: LiveCounters = {
        totalConfirmedBids: confirmed.length,
        participantCount: new Set(confirmed.map((bid) => bid.userId)).size,
        // A rebuild is a change like any other: a poller must notice it.
        version: (await this.readVersion(tx, auctionId)) + 1,
      };

      await tx.$executeRaw`
        INSERT INTO "AuctionStats"
          ("auctionId", "totalConfirmedBids", "participantCount", "version", "updatedAt")
        VALUES (
          ${auctionId}::uuid,
          ${totals.totalConfirmedBids},
          ${totals.participantCount},
          ${totals.version},
          ${now}
        )
        ON CONFLICT ("auctionId") DO UPDATE SET
          "totalConfirmedBids" = ${totals.totalConfirmedBids},
          "participantCount" = ${totals.participantCount},
          "version" = ${totals.version},
          "updatedAt" = ${now}
      `;

      this.logger.log(
        `Rebuilt counters for ${auctionId}: ${totals.totalConfirmedBids} bids, ${totals.participantCount} bidders`,
      );
      return totals;
    });
  }

  // --- reads ----------------------------------------------------------------

  /** The live numbers. A auction nobody has bid on yet has no row, which means zero. */
  async countersFor(auctionId: string): Promise<LiveCounters> {
    const stats = await this.prisma.auctionStats.findUnique({ where: { auctionId } });
    if (!stats) return EMPTY_COUNTERS;

    return {
      totalConfirmedBids: stats.totalConfirmedBids,
      participantCount: stats.participantCount,
      version: stats.version,
    };
  }

  /** The lowest amount exactly one person has confirmed, right now. */
  async lowestUniqueAmount(auctionId: string): Promise<number | null> {
    const rows = await this.prisma.$queryRaw<{ amountSantim: number }[]>`
      SELECT "amountSantim" FROM "AuctionAmount"
      WHERE "auctionId" = ${auctionId}::uuid AND "confirmedCount" = 1
      ORDER BY "amountSantim" LIMIT 1
    `;
    return rows[0] ? Number(rows[0].amountSantim) : null;
  }

  /**
   * What each of one bidder's confirmed bids looks like at this moment: shared with
   * somebody else, unique, or the lowest unique of the lot.
   *
   * Only ever the caller's own bids, and only ever a word about them — never another
   * bidder's amount, and never how close anybody else is.
   */
  async feedbackFor(auctionId: string, userId: string): Promise<Map<string, BidFeedback>> {
    const rows = await this.prisma.$queryRaw<
      { id: string; amountSantim: number; confirmedCount: number }[]
    >`
      SELECT b."id", b."amountSantim", COALESCE(a."confirmedCount", 0) AS "confirmedCount"
      FROM "Bid" b
      LEFT JOIN "AuctionAmount" a
        ON a."auctionId" = b."auctionId" AND a."amountSantim" = b."amountSantim"
      WHERE b."auctionId" = ${auctionId}::uuid
        AND b."userId" = ${userId}::uuid
        AND b."status" = 'CONFIRMED'
    `;
    if (rows.length === 0) return new Map();

    const lowestUnique = await this.lowestUniqueAmount(auctionId);

    const feedback = new Map<string, BidFeedback>();
    for (const row of rows) {
      if (Number(row.confirmedCount) > 1) {
        feedback.set(row.id, BidFeedback.NOT_UNIQUE);
      } else if (lowestUnique !== null && Number(row.amountSantim) === lowestUnique) {
        feedback.set(row.id, BidFeedback.LOWEST_UNIQUE);
      } else {
        feedback.set(row.id, BidFeedback.UNIQUE);
      }
    }

    return feedback;
  }

  /** Confirmed amounts and their counts, as the counters hold them. */
  async amountCounts(auctionId: string): Promise<{ amountSantim: number; count: number }[]> {
    const rows = await this.prisma.auctionAmount.findMany({
      where: { auctionId },
      orderBy: { amountSantim: 'asc' },
    });
    return rows.map((row) => ({ amountSantim: row.amountSantim, count: row.confirmedCount }));
  }

  // --- internals ------------------------------------------------------------

  private async bumpStats(
    tx: Tx,
    auctionId: string,
    bidDelta: number,
    participantDelta: number,
  ): Promise<void> {
    const now = this.clock.now();

    await tx.$executeRaw`
      INSERT INTO "AuctionStats"
        ("auctionId", "totalConfirmedBids", "participantCount", "version", "updatedAt")
      VALUES (
        ${auctionId}::uuid,
        GREATEST(0, ${bidDelta}),
        GREATEST(0, ${participantDelta}),
        1,
        ${now}
      )
      ON CONFLICT ("auctionId") DO UPDATE SET
        "totalConfirmedBids" = GREATEST(0, "AuctionStats"."totalConfirmedBids" + ${bidDelta}),
        "participantCount" = GREATEST(0, "AuctionStats"."participantCount" + ${participantDelta}),
        "version" = "AuctionStats"."version" + 1,
        "updatedAt" = ${now}
    `;
  }

  private async readVersion(client: Client, auctionId: string): Promise<number> {
    const stats = await client.auctionStats.findUnique({
      where: { auctionId },
      select: { version: true },
    });
    return stats?.version ?? 0;
  }
}
