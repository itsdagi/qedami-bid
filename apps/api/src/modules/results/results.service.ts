import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type Auction, type AuctionResult } from '@prisma/client';
import { ErrorCode, PaymentStatus } from '@qedami/shared';
import { Clock } from '../../common/clock';
import { DomainEvent, DomainEvents } from '../../common/domain-events';
import { ApiError } from '../../common/errors/api-error';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { JobsService, JobType, uniqueKeyFor } from '../jobs';
import { PaymentEventSource, PaymentVerificationService } from '../payments';
import { FraudService } from '../fraud/fraud.service';
import { bidSetHash } from './bid-set-hash';
import { ALGORITHM_VERSION, computeResult, type ComputedResult, type ConfirmedBid } from './compute-result';
import { crossCheckWinner } from './results.cross-check';
import { scheduleWinnerOrderJobs, winnerOrderFields } from '../orders/winner-order';

/** Advisory lock class for result computation, kept apart from the cron runner's. */
export const RESULT_LOCK_CLASS = 714_250_002;

/** How long to wait before trying an unsettled auction's result again. */
export const RESULT_RETRY_MINUTES = 5;

/** After this long with payments still unresolved, staff need to look. */
export const RESULT_ALERT_AFTER_HOURS = 2;

export type ResultOutcome =
  | 'RESULTED'
  | 'NO_WINNER'
  /** Another worker holds the lock, or the auction was settled already. */
  | 'ALREADY_DONE'
  | 'NOT_CLOSED'
  /** Payments are still unresolved; the job comes back in five minutes. */
  | 'WAITING_FOR_PAYMENTS';

export interface ResultRun {
  outcome: ResultOutcome;
  auctionId: string;
  result?: AuctionResult;
  orderId?: string;
  /** Payments that could not be verified, when the run is waiting on them. */
  unresolvedPayments?: number;
}

export interface DryRun extends ComputedResult {
  auctionId: string;
  bidSetHash: string;
  algorithmVersion: string;
  computedAt: string;
  ineligibleUserIds: string[];
  crossCheckAgrees: boolean;
}

type Tx = Prisma.TransactionClient;

/**
 * The winning logic engine. At `resultsAt` it settles whatever payments are still in
 * flight, then computes the result once and saves it where anybody can check it.
 *
 * Two things make a result trustworthy: the rule itself is a pure function with no
 * clock and no database in it, and the numbers it was computed from are published as a
 * hash and a CSV. Two things make it safe to run twice: `AuctionResult`'s primary key
 * is the auction, and the auction only leaves `CLOSED` through a conditional update.
 */
@Injectable()
export class ResultsService {
  private readonly logger = new Logger(ResultsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly verification: PaymentVerificationService,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    private readonly fraud: FraudService,
    private readonly events: DomainEvents,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  /**
   * The `auction.result` job.
   *
   * `force` is the admin escape hatch for a provider that never comes back: unresolved
   * payments are treated as late, which is what they are by then.
   */
  async settleAuction(
    auctionId: string,
    options: { force?: boolean; actorId?: string | null } = {},
  ): Promise<ResultRun> {
    const auction = await this.requireAuction(auctionId);

    if (auction.status !== 'CLOSED') {
      // A second run, or an auction cancelled before its results were due.
      const done = auction.status === 'RESULTED' || auction.status === 'NO_WINNER';
      this.logger.log(`Auction ${auction.slug} is ${auction.status}; nothing to compute`);
      return { outcome: done ? 'ALREADY_DONE' : 'NOT_CLOSED', auctionId };
    }

    // Always try to settle first: a payment that can be verified must be counted,
    // forced run or not.
    const unresolved = await this.settlePayments(auction);

    if (unresolved > 0) {
      if (!options.force) return this.waitForPayments(auction, unresolved);

      /*
       * A forced run computes without them. Their bids are still `PENDING_PAYMENT`, so
       * they count for nothing — which is what "treated as late" means here. The money
       * is not written off: reconciliation keeps verifying those payments, and when the
       * provider finally answers `PAID` it will be after `closesAt`, so B5 marks the
       * bids `LATE` and queues the refund by itself.
       */
      this.logger.warn(
        { auctionId: auction.id, unresolved },
        'Forcing a result with payments still unresolved',
      );
      await this.audit.record({
        actorId: options.actorId ?? null,
        action: AuditAction.RESULT_FORCED,
        entityType: AuditEntity.AUCTION,
        entityId: auction.id,
        after: { unresolved, at: this.clock.isoNow() },
      });
    }

    return this.compute(auction, options);
  }

  /** `POST /admin/auctions/:id/results/dry-run`: the same sums, saved nowhere. */
  async dryRun(auctionId: string): Promise<DryRun> {
    const auction = await this.requireAuction(auctionId);

    if (auction.status !== 'CLOSED') {
      throw new ApiError(
        ErrorCode.AUCTION_NOT_OPEN,
        `A result can only be tried out once an auction is CLOSED; this one is ${auction.status}`,
        { status: auction.status },
      );
    }

    const bids = await this.confirmedBids(this.prisma, auctionId);
    const ineligible = await this.ineligibleUserIds(this.prisma, bids);
    const computed = computeResult(bids, ineligible);
    const agrees = await this.crossCheckAgrees(this.prisma, auctionId, bids);

    return {
      ...computed,
      auctionId,
      bidSetHash: bidSetHash(bids),
      algorithmVersion: ALGORITHM_VERSION,
      computedAt: this.clock.isoNow(),
      ineligibleUserIds: [...ineligible],
      crossCheckAgrees: agrees,
    };
  }

  // --- settle ---------------------------------------------------------------

  /**
   * Ask the provider about every checkout still in flight. A wallet that confirmed a
   * payment seconds before the close must be counted, so no result is computed while
   * one of these is still unanswered.
   */
  private async settlePayments(auction: Auction): Promise<number> {
    const pending = await this.prisma.payment.findMany({
      where: {
        status: { in: [PaymentStatus.CREATED, PaymentStatus.PENDING] },
        bids: { some: { auctionId: auction.id } },
      },
    });

    let unresolved = 0;
    for (const payment of pending) {
      try {
        const outcome = await this.verification.verifyAndApply(
          payment,
          PaymentEventSource.VERIFY,
        );
        // Still pending with the provider is still unresolved, however politely.
        if (!outcome.changed) unresolved += 1;
      } catch (error) {
        this.logger.warn(
          { paymentId: payment.id, err: error instanceof Error ? error.message : error },
          'Could not verify a payment while settling an auction',
        );
        unresolved += 1;
      }
    }

    return unresolved;
  }

  /** Come back in five minutes, and tell staff if this has been going on for hours. */
  private async waitForPayments(auction: Auction, unresolved: number): Promise<ResultRun> {
    const now = this.clock.now();
    const overdueBy = now.getTime() - auction.resultsAt.getTime();
    const alert = overdueBy > RESULT_ALERT_AFTER_HOURS * 3_600_000;

    await this.jobs.enqueue(
      JobType.AUCTION_RESULT,
      { auctionId: auction.id },
      {
        runAt: this.clock.plusMinutes(RESULT_RETRY_MINUTES, now),
        uniqueKey: uniqueKeyFor(JobType.AUCTION_RESULT, auction.id),
      },
    );

    if (alert) {
      this.logger.error(
        { auctionId: auction.id, unresolved, overdueMinutes: Math.round(overdueBy / 60_000) },
        'Auction result is overdue: payments still unresolved',
      );
      await this.audit.record({
        actorId: null,
        action: AuditAction.RESULT_OVERDUE,
        entityType: AuditEntity.AUCTION,
        entityId: auction.id,
        after: { unresolved, resultsAt: auction.resultsAt.toISOString(), at: now.toISOString() },
      });
    } else {
      this.logger.log(
        `Auction ${auction.slug}: ${unresolved} payments unresolved; retrying in ${RESULT_RETRY_MINUTES} minutes`,
      );
    }

    return { outcome: 'WAITING_FOR_PAYMENTS', auctionId: auction.id, unresolvedPayments: unresolved };
  }

  // --- compute and save -----------------------------------------------------

  private async compute(
    auction: Auction,
    options: { force?: boolean; actorId?: string | null },
  ): Promise<ResultRun> {
    const now = this.clock.now();

    const run: ResultRun = await this.prisma.$transaction(
      async (tx): Promise<ResultRun> => {
        // Only one worker computes a result. The loser does not wait for the lock: it
        // leaves, and the winner's conditional update is what the loser would have found.
        if (!(await this.tryLock(tx, auction.id))) {
          return { outcome: 'ALREADY_DONE' as ResultOutcome, auctionId: auction.id };
        }

        const fresh = await tx.auction.findUniqueOrThrow({ where: { id: auction.id } });
        if (fresh.status !== 'CLOSED') {
          return { outcome: 'ALREADY_DONE' as ResultOutcome, auctionId: auction.id };
        }

        const bids = await this.confirmedBids(tx, auction.id);
        const ineligible = await this.ineligibleUserIds(tx, bids);
        const computed = computeResult(bids, ineligible);

        // The database's own answer to the same question, as a guard against a bug in
        // the function above. A disagreement stops everything rather than publishing.
        if (!(await this.crossCheckAgrees(tx, auction.id, bids))) {
          throw new CrossCheckError(auction.id);
        }

        const status = computed.winner ? 'RESULTED' : 'NO_WINNER';
        const moved = await tx.auction.updateMany({
          where: { id: auction.id, status: 'CLOSED' },
          data: { status },
        });
        if (moved.count === 0) {
          return { outcome: 'ALREADY_DONE' as ResultOutcome, auctionId: auction.id };
        }

        const result = await tx.auctionResult.create({
          data: {
            auctionId: auction.id,
            winningBidId: computed.winner?.id ?? null,
            winnerUserId: computed.winner?.userId ?? null,
            winningAmountSantim: computed.winner?.amountSantim ?? null,
            // 0 is the original winner; B9 raises it when one forfeits.
            fallbackRank: 0,
            totalConfirmedBids: computed.totalConfirmedBids,
            totalParticipants: computed.totalParticipants,
            uniqueAmountCount: computed.uniqueAmountCount,
            bidSetHash: bidSetHash(bids),
            algorithmVersion: ALGORITHM_VERSION,
            computedAt: now,
            publishedAt: now,
          },
        });

        const orderId = computed.winner
          ? await this.createWinnerOrder(tx, auction, computed.winner, now)
          : undefined;

        await this.audit.record(
          {
            actorId: options.actorId ?? null,
            action: AuditAction.AUCTION_RESULTED,
            entityType: AuditEntity.AUCTION,
            entityId: auction.id,
            before: { status: 'CLOSED' },
            after: {
              status,
              winningAmountSantim: computed.winner?.amountSantim ?? null,
              winnerUserId: computed.winner?.userId ?? null,
              totalConfirmedBids: computed.totalConfirmedBids,
              uniqueAmountCount: computed.uniqueAmountCount,
              bidSetHash: result.bidSetHash,
              forced: options.force === true,
            },
          },
          tx,
        );

        return { outcome: status as ResultOutcome, auctionId: auction.id, result, orderId };
      },
      // The bids must not change under the computation: every read in here sees one
      // snapshot, so the hash describes exactly the set the winner came from.
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    ).catch(async (error: unknown): Promise<ResultRun> => {
      if (error instanceof CrossCheckError) {
        await this.alertCrossCheck(auction);
        throw new ApiError(
          ErrorCode.INTERNAL_ERROR,
          'The result cross-check disagreed; staff have been alerted and nothing was published',
          { auctionId: auction.id },
        );
      }
      // Two runs reaching the insert together: the primary key settles it.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return { outcome: 'ALREADY_DONE' as ResultOutcome, auctionId: auction.id };
      }
      throw error;
    });

    if (run.orderId) {
      // The winner has 48 hours; the queue is what holds them to it.
      const order = await this.prisma.order.findUniqueOrThrow({ where: { id: run.orderId } });
      await scheduleWinnerOrderJobs(this.jobs, order, this.clock.now());
    }

    if (run.outcome === 'RESULTED' || run.outcome === 'NO_WINNER') {
      this.events.emit(DomainEvent.AUCTION_RESULTED, {
        auctionId: auction.id,
        status: run.outcome,
        winnerUserId: run.result?.winnerUserId ?? null,
        winningAmountSantim: run.result?.winningAmountSantim ?? null,
        orderId: run.orderId ?? null,
      });
      this.logger.log(
        `Auction ${auction.slug} is ${run.outcome}` +
          (run.result?.winningAmountSantim
            ? ` at ${run.result.winningAmountSantim} santim`
            : ''),
      );
    }

    return run;
  }

  /**
   * The winner's order, due `WINNER_PAYMENT_HOURS` from now. B9 owns what happens to it
   * from here: the checkout, the delivery address, and the fallback if nobody pays.
   */
  private async createWinnerOrder(
    tx: Tx,
    auction: Auction,
    winner: ConfirmedBid,
    now: Date,
  ): Promise<string> {
    const order = await tx.order.create({
      data: winnerOrderFields(
        auction,
        winner,
        this.clock.plusHours(this.config.get('WINNER_PAYMENT_HOURS'), now),
      ),
    });
    return order.id;
  }

  // --- the pieces the computation needs -------------------------------------

  /**
   * Every confirmed bid of the auction. B5 confirms a bid only when its payment was
   * verified at or before `closesAt`, so `CONFIRMED` already carries that rule and the
   * SQL cross-check can use the same single condition.
   */
  async confirmedBids(client: PrismaService | Tx, auctionId: string): Promise<ConfirmedBid[]> {
    return client.bid.findMany({
      where: { auctionId, status: 'CONFIRMED' },
      select: { id: true, userId: true, amountSantim: true },
      orderBy: [{ amountSantim: 'asc' }, { id: 'asc' }],
    });
  }

  /**
   * Bidders who may not win: anyone not `ACTIVE`, and anyone a fraud flag stands
   * against (B13's rule). Their bids still count towards uniqueness.
   */
  async ineligibleUserIds(
    client: PrismaService | Tx,
    bids: ConfirmedBid[],
  ): Promise<Set<string>> {
    const userIds = [...new Set(bids.map((bid) => bid.userId))];
    if (userIds.length === 0) return new Set();

    const [inactive, flagged] = await Promise.all([
      client.user.findMany({
        where: { id: { in: userIds }, status: { not: 'ACTIVE' } },
        select: { id: true },
      }),
      // B13 owns the fraud signals, and decides what counts: an open HIGH flag blocks
      // a win until somebody has looked at it, and a confirmed flag blocks it for good.
      this.fraud.ineligibleFrom(client, userIds),
    ]);

    return new Set([...inactive.map((row) => row.id), ...flagged]);
  }

  /** True when Postgres picks the same winning amount as `computeResult` does. */
  private async crossCheckAgrees(
    client: PrismaService | Tx,
    auctionId: string,
    bids: ConfirmedBid[],
  ): Promise<boolean> {
    const fromSql = await crossCheckWinner(client, auctionId);
    // The cross-check knows nothing about eligibility, so compare it with the result
    // that knows nothing about eligibility either.
    const fromTs = computeResult(bids).winner;

    const agrees =
      (fromSql?.amountSantim ?? null) === (fromTs?.amountSantim ?? null) &&
      (fromSql?.bidId ?? null) === (fromTs?.id ?? null);

    if (!agrees) {
      this.logger.error(
        {
          auctionId,
          sql: fromSql,
          typescript: fromTs && { bidId: fromTs.id, amountSantim: fromTs.amountSantim },
        },
        'Result cross-check disagreed',
      );
    }
    return agrees;
  }

  private async alertCrossCheck(auction: Auction): Promise<void> {
    await this.audit.record({
      actorId: null,
      action: AuditAction.RESULT_CROSS_CHECK_FAILED,
      entityType: AuditEntity.AUCTION,
      entityId: auction.id,
      after: { at: this.clock.isoNow(), status: auction.status },
    });
  }

  /**
   * `pg_try_advisory_xact_lock` inside the computing transaction. A transaction lock
   * rather than a session one because Prisma runs on a pool: only inside an interactive
   * transaction is the connection the same for every statement.
   */
  private async tryLock(tx: Tx, auctionId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(${RESULT_LOCK_CLASS}, hashtext(${auctionId})) AS locked
    `;
    return rows[0]?.locked === true;
  }

  private async requireAuction(auctionId: string): Promise<Auction> {
    const auction = await this.prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) throw ApiError.notFound('Auction');
    return auction;
  }
}

/** Thrown inside the transaction so nothing is saved when the two answers differ. */
class CrossCheckError extends Error {
  constructor(readonly auctionId: string) {
    super(`Result cross-check disagreed for auction ${auctionId}`);
    this.name = 'CrossCheckError';
  }
}
