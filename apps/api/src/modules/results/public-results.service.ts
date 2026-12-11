import { Injectable } from '@nestjs/common';
import type { Auction, AuctionResult } from '@prisma/client';
import { BidOutcome, ErrorCode } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { PrismaService } from '../../infra/prisma.service';
import { bidsCsv } from './bid-set-hash';
import { amountDistribution } from './compute-result';
import {
  DISTRIBUTION_PAGE_SIZE,
  toPublicResultView,
  type AmountCount,
  type PublicResultView,
} from './results.view';

/** Auction statuses whose result is published. */
const PUBLISHED_STATUSES = ['RESULTED', 'NO_WINNER'] as const;

/**
 * The published result: what anybody can read, and the CSV they can recompute the hash
 * from. Nothing here reveals who bid what — only the amounts and how many bids each
 * amount had.
 */
@Injectable()
export class PublicResultsService {
  constructor(private readonly prisma: PrismaService) {}

  async find(
    auctionId: string,
    page: { cursor?: string; limit?: number } = {},
  ): Promise<PublicResultView> {
    const { auction, result } = await this.requirePublished(auctionId);

    const bids = await this.prisma.bid.findMany({
      where: { auctionId, status: 'CONFIRMED' },
      select: { id: true, userId: true, amountSantim: true },
    });

    const all = amountDistribution(bids);
    const { rows, nextCursor } = pageDistribution(all, page);

    const winner = result.winnerUserId
      ? await this.prisma.user.findUnique({
          where: { id: result.winnerUserId },
          select: { fullName: true, phone: true },
        })
      : null;

    return toPublicResultView(result, auction.status, winner, rows, nextCursor);
  }

  /** `bidId,amountSantim` for every confirmed bid, in bid-id order. */
  async bidsCsvFor(auctionId: string): Promise<string> {
    await this.requirePublished(auctionId);

    const bids = await this.prisma.bid.findMany({
      where: { auctionId, status: 'CONFIRMED' },
      select: { id: true, amountSantim: true },
    });

    return bidsCsv(bids);
  }

  /**
   * The final word on each of a bidder's own bids, once the auction is resulted.
   * Uniqueness is counted over every confirmed bid, exactly as the winner was chosen.
   */
  async outcomesFor(auctionId: string, userId: string): Promise<Map<string, BidOutcome>> {
    const auction = await this.prisma.auction.findUnique({
      where: { id: auctionId },
      select: { status: true },
    });
    if (!auction || !isPublished(auction.status)) return new Map();

    const [bids, result] = await Promise.all([
      this.prisma.bid.findMany({
        where: { auctionId },
        select: { id: true, userId: true, amountSantim: true, status: true },
      }),
      this.prisma.auctionResult.findUnique({ where: { auctionId } }),
    ]);

    const counts = new Map<number, number>();
    for (const bid of bids) {
      if (bid.status !== 'CONFIRMED') continue;
      counts.set(bid.amountSantim, (counts.get(bid.amountSantim) ?? 0) + 1);
    }

    const outcomes = new Map<string, BidOutcome>();
    for (const bid of bids) {
      if (bid.userId !== userId) continue;

      if (bid.status === 'EXPIRED') {
        outcomes.set(bid.id, BidOutcome.EXPIRED);
      } else if (bid.status === 'LATE') {
        outcomes.set(bid.id, BidOutcome.LATE);
      } else if (bid.status === 'CONFIRMED') {
        if (result?.winningBidId === bid.id) outcomes.set(bid.id, BidOutcome.WON);
        else if (counts.get(bid.amountSantim) === 1) {
          outcomes.set(bid.id, BidOutcome.UNIQUE_NOT_LOWEST);
        } else outcomes.set(bid.id, BidOutcome.NOT_UNIQUE);
      }
      // A REFUNDED or DISQUALIFIED bid has no outcome of its own in these five words;
      // its status already says what happened to it.
    }

    return outcomes;
  }

  private async requirePublished(
    auctionId: string,
  ): Promise<{ auction: Auction; result: AuctionResult }> {
    const auction = await this.prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) throw ApiError.notFound('Auction');

    if (!isPublished(auction.status)) {
      throw new ApiError(
        ErrorCode.BIDS_HIDDEN_UNTIL_CLOSE,
        'This auction has no published result yet',
        { status: auction.status },
      );
    }

    const result = await this.prisma.auctionResult.findUnique({ where: { auctionId } });
    if (!result) throw ApiError.notFound('Result');

    return { auction, result };
  }
}

function isPublished(status: string): boolean {
  return (PUBLISHED_STATUSES as readonly string[]).includes(status);
}

/**
 * The distribution is paged by amount, which is both the sort key and a stable cursor:
 * the set of confirmed bids cannot change once a result is published.
 */
function pageDistribution(
  all: AmountCount[],
  page: { cursor?: string; limit?: number },
): { rows: AmountCount[]; nextCursor: string | null } {
  const limit = Math.min(page.limit ?? DISTRIBUTION_PAGE_SIZE, DISTRIBUTION_PAGE_SIZE);
  const after = page.cursor === undefined ? null : Number(page.cursor);

  if (after !== null && Number.isNaN(after)) {
    throw ApiError.validation('cursor must be an amount in santim', {
      fields: [{ field: 'cursor', constraints: ['must be a number'] }],
    });
  }

  const remaining = after === null ? all : all.filter((row) => row.amountSantim > after);
  const rows = remaining.slice(0, limit);
  const hasMore = remaining.length > rows.length;

  return {
    rows,
    nextCursor: hasMore ? String(rows[rows.length - 1].amountSantim) : null,
  };
}
