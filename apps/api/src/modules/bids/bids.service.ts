import { Injectable, Logger } from '@nestjs/common';
import type { Auction } from '@prisma/client';
import {
  ACTIVE_BID_AUCTION_STATUSES,
  ErrorCode,
  LIVE_BID_STATUSES,
  PAST_BID_AUCTION_STATUSES,
  PaymentPurpose,
  PaymentStatus,
} from '@qedami/shared';
import { Clock } from '../../common/clock';
import { ApiError } from '../../common/errors/api-error';
import { weakEtag } from '../../common/etag';
import { buildPage, pageSize, type Page } from '../../common/pagination';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import type { CheckoutView } from '../payments/payment.view';
import { PublicResultsService } from '../results/public-results.service';
import { LimitsService } from '../limits/limits.service';
import { LiveCountersService } from '../live/live-counters.service';
import { effectiveStatus } from '../live/live.service';
import { EligibilityService } from '../users/eligibility.service';
import { FraudSignalsService } from '../fraud/fraud-signals.service';
import { checkAmounts, repeatedAmounts } from './bid-amounts';
import { toMyBidView, toMyBidsGroup, type MyBidView, type MyBidsGroup } from './bid.view';
import { BidsTab, type MyBidsQuery, type PlaceBidsDto } from './dto';

/**
 * How many entry-fee checkouts one bidder may have open in one auction. Three is
 * enough for a wallet that keeps timing out, and few enough that nobody can hold a
 * stack of amounts without paying.
 */
export const MAX_PENDING_PAYMENTS_PER_AUCTION = 3;

/** Payment statuses that are still holding the bidder's amounts. */
const UNSETTLED_PAYMENT_STATUSES = [PaymentStatus.CREATED, PaymentStatus.PENDING];

export interface PlaceBidsInput {
  userId: string;
  auctionId: string;
  dto: PlaceBidsDto;
  idempotencyKey?: string;
}

/**
 * Bid placement. The checks run in the order the specification sets out, so a bidder
 * is always told the first thing that is actually wrong rather than whichever rule
 * happened to be cheapest to evaluate.
 *
 * A bid is never worth anything until its payment is confirmed (B5): this module only
 * ever writes `PENDING_PAYMENT` rows and hands the checkout back.
 */
@Injectable()
export class BidsService {
  private readonly logger = new Logger(BidsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly results: PublicResultsService,
    private readonly counters: LiveCountersService,
    private readonly limits: LimitsService,
    private readonly eligibility: EligibilityService,
    private readonly signals: FraudSignalsService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  async placeBids(input: PlaceBidsInput): Promise<CheckoutView> {
    const { userId, auctionId, dto } = input;

    // A repeat of a request we already answered is that same answer, before anything
    // else: the first attempt's own bids would otherwise look like a clash.
    if (input.idempotencyKey) {
      const already = await this.payments.findCheckoutByIdempotencyKey(
        input.idempotencyKey,
        userId,
      );
      if (already) return already;
    }

    // 1. May this account bid at all? (B3's one answer, which B10 extends.)
    await this.eligibility.assertCanBid(userId);

    // 2. Is the auction taking bids?
    const auction = await this.requireBiddable(auctionId);

    // 3. Is the request itself well formed? (Count and integers are the DTO's job.)
    const repeated = repeatedAmounts(dto.amountsSantim);
    if (repeated.length > 0) {
      throw ApiError.validation('Each amount may only appear once in a request', {
        fields: [{ field: 'amountsSantim', constraints: ['amounts must not repeat'] }],
        amounts: repeated,
      });
    }

    // 4. Is every amount one this auction allows?
    const problems = checkAmounts(dto.amountsSantim, auction);
    if (problems.length > 0) {
      const problem = problems[0];
      throw new ApiError(problem.code, amountMessage(problem.code), {
        amounts: problem.amounts,
        ...problem.details,
      });
    }

    const live = await this.prisma.bid.findMany({
      where: { auctionId, userId, status: { in: LIVE_BID_STATUSES } },
      select: { amountSantim: true },
    });

    // 5. Is the bidder already holding one of these amounts?
    const held = new Set(live.map((bid) => bid.amountSantim));
    const clashes = dto.amountsSantim.filter((amount) => held.has(amount));
    if (clashes.length > 0) {
      throw new ApiError(
        ErrorCode.BID_DUPLICATE_AMOUNT,
        'You already have a live bid at one of those amounts',
        { amounts: clashes },
      );
    }

    // 6. Would this take the bidder past the auction's own per-user limit?
    if (auction.maxBidsPerUser !== null) {
      const total = live.length + dto.amountsSantim.length;
      if (total > auction.maxBidsPerUser) {
        throw new ApiError(
          ErrorCode.BID_LIMIT_REACHED,
          `This auction allows ${auction.maxBidsPerUser} bids per person`,
          {
            maxBidsPerUser: auction.maxBidsPerUser,
            liveBids: live.length,
            requested: dto.amountsSantim.length,
          },
        );
      }
    }

    // 7. Would this take the bidder past a cap they set for themselves? (B10)
    await this.limits.assertWithinLimits(userId, auction.entryFeeSantim * dto.amountsSantim.length);

    // 8. How many checkouts is this bidder already sitting on?
    await this.assertNotTooManyPending(userId, auctionId);

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, phone: true, fullName: true },
    });

    const checkout = await this.payments.createEntryFeePayment({
      user,
      auction,
      amountsSantim: dto.amountsSantim,
      method: dto.method,
      idempotencyKey: input.idempotencyKey,
    });

    this.logger.log(
      `${dto.amountsSantim.length} bids placed on ${auction.slug}, payment ${checkout.paymentId}`,
    );

    // B13's velocity signal. A signal that cannot be computed must never cost somebody
    // a checkout they have already been given, so it is logged and forgotten.
    try {
      await this.signals.onBidsPlaced(userId, auctionId);
    } catch (error) {
      this.logger.error({ err: error, userId, auctionId }, 'Velocity check failed');
    }

    return checkout;
  }

  // --- reads ----------------------------------------------------------------

  /**
   * `GET /auctions/:id/my-bids`: only ever the caller's own, sorted by amount.
   *
   * While the auction runs each confirmed bid carries B8's live `feedback`, unless the
   * auction is `BLIND`; once it is resulted each carries B7's final `outcome`. The ETag
   * changes when either could have: this is polled every fifteen seconds.
   */
  async myBids(
    auctionId: string,
    userId: string,
  ): Promise<{ payload: { data: MyBidView[] }; etag: string }> {
    // Confirm the auction exists, so a wrong id is a 404 rather than an empty list.
    const auction = await this.prisma.auction.findUnique({
      where: { id: auctionId },
      select: { id: true, status: true, closesAt: true, feedbackMode: true },
    });
    if (!auction) throw ApiError.notFound('Auction');

    const status = effectiveStatus(auction, this.clock.now());
    const resulted = status === 'RESULTED' || status === 'NO_WINNER';

    const [bids, outcomes, feedback, counters] = await Promise.all([
      this.prisma.bid.findMany({
        where: { auctionId, userId },
        orderBy: [{ amountSantim: 'asc' }, { id: 'asc' }],
        include: { payment: { select: { status: true } } },
      }),
      // Empty until the auction is resulted (B7).
      this.results.outcomesFor(auctionId, userId),
      // A BLIND auction tells a bidder nothing about uniqueness until the results.
      auction.feedbackMode === 'BLIND' || resulted
        ? Promise.resolve(new Map())
        : this.counters.feedbackFor(auctionId, userId),
      this.counters.countersFor(auctionId),
    ]);

    return {
      payload: { data: bids.map((bid) => toMyBidView(bid, outcomes, feedback)) },
      etag: weakEtag(
        counters.version,
        status,
        bids.length,
        bids.map((bid) => bid.status).join('.'),
      ),
    };
  }

  /** `GET /me/bids`: the caller's bids grouped by auction, newest close first. */
  async myAuctions(userId: string, query: MyBidsQuery): Promise<Page<MyBidsGroup>> {
    const take = pageSize(query.limit);
    const statuses =
      (query.tab ?? BidsTab.active) === BidsTab.active
        ? ACTIVE_BID_AUCTION_STATUSES
        : PAST_BID_AUCTION_STATUSES;

    const auctions = await this.prisma.auction.findMany({
      where: { status: { in: statuses }, bids: { some: { userId } } },
      // Two keys, so a cursor can never repeat or skip a row.
      orderBy: [{ closesAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: {
        bids: {
          where: { userId },
          orderBy: [{ amountSantim: 'asc' }, { id: 'asc' }],
          include: { payment: { select: { status: true } } },
        },
      },
    });

    const page = buildPage(auctions, take);

    const groups = await Promise.all(
      page.data.map(async (row) =>
        toMyBidsGroup(row, await this.results.outcomesFor(row.id, userId)),
      ),
    );

    return { data: groups, meta: page.meta };
  }

  // --- internals ------------------------------------------------------------

  /**
   * Bidding stops `BID_CUTOFF_SECONDS` before the close, so a payment started at the
   * last moment still has a chance of being confirmed in time.
   */
  private async requireBiddable(auctionId: string): Promise<Auction> {
    const auction = await this.prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) throw ApiError.notFound('Auction');

    const cutoffSeconds = this.config.get('BID_CUTOFF_SECONDS');
    const lastCall = new Date(auction.closesAt.getTime() - cutoffSeconds * 1000);

    if (auction.status !== 'OPEN' || this.clock.now() >= lastCall) {
      throw new ApiError(
        ErrorCode.AUCTION_NOT_OPEN,
        auction.status === 'OPEN'
          ? 'This auction has stopped taking bids'
          : `This auction is ${auction.status}`,
        {
          status: auction.status,
          closesAt: auction.closesAt.toISOString(),
          bidsCloseAt: lastCall.toISOString(),
          cutoffSeconds,
        },
      );
    }

    return auction;
  }

  private async assertNotTooManyPending(userId: string, auctionId: string): Promise<void> {
    const pending = await this.prisma.payment.count({
      where: {
        userId,
        purpose: PaymentPurpose.ENTRY_FEE,
        status: { in: UNSETTLED_PAYMENT_STATUSES },
        bids: { some: { auctionId } },
      },
    });

    if (pending >= MAX_PENDING_PAYMENTS_PER_AUCTION) {
      throw new ApiError(
        ErrorCode.TOO_MANY_PENDING_PAYMENTS,
        'Finish or cancel one of your unpaid checkouts first',
        { pending, limit: MAX_PENDING_PAYMENTS_PER_AUCTION },
      );
    }
  }
}

function amountMessage(code: ErrorCode): string {
  return code === ErrorCode.BID_OUT_OF_RANGE
    ? 'Some amounts are outside this auction’s range'
    : 'Some amounts are not on this auction’s step';
}
