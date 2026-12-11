import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { DomainEvent, DomainEvents } from '../../src/common/domain-events';
import { AuditAction } from '../../src/modules/audit';
import { JobRunner, JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { MockProvider } from '../../src/modules/payments';
import {
  ALGORITHM_VERSION,
  RESULT_RETRY_MINUTES,
  ResultsService,
  bidSetHash,
  computeResult,
  crossCheckWinner,
} from '../../src/modules/results';
import { createAuctionRow, createPaidBid } from '../factories/auctions';
import { createBidder, createPendingPayment } from '../factories/payments';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('the result job (B7)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let results: ResultsService;
  let runner: JobRunner;
  let mock: MockProvider;
  let events: DomainEvents;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    results = app.get(ResultsService);
    runner = app.get(JobRunner);
    mock = app.get(MockProvider);
    events = app.get(DomainEvents);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    await prisma.order.deleteMany({});
    await prisma.auctionResult.deleteMany({});
    await prisma.paymentEvent.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.auctionAmount.deleteMany({});
    await prisma.auctionStats.deleteMany({});
    await prisma.auction.deleteMany({});
    mock.clear();
    events.clear();
    jest.restoreAllMocks();
  });

  /** An auction that closed an hour ago, whose results are due now. */
  async function closedAuction(overrides: Record<string, unknown> = {}): Promise<Auction> {
    const closesAt = new Date(Date.now() - HOUR);
    return createAuctionRow(prisma, {
      status: 'CLOSED',
      startsAt: new Date(closesAt.getTime() - 24 * HOUR),
      closesAt,
      resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      deliveryFeeSantim: 15_000,
      ...overrides,
    });
  }

  /** Confirm `amounts` for a brand-new bidder, as a paid checkout would have. */
  async function bidder(auction: Auction, amounts: number[], fullName = 'Test Bidder') {
    const user = await createBidder(prisma, { fullName });
    const bids = [];
    for (const amountSantim of amounts) {
      const { bid } = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: user.id,
        amountSantim,
      });
      bids.push(bid);
    }
    return { user, bids };
  }

  describe('the worked example', () => {
    it('gives Kebede the win at 137 and opens his order', async () => {
      const auction = await closedAuction();
      const abebe = await bidder(auction, [100], 'Abebe Bikila');
      const sara = await bidder(auction, [100, 305], 'Sara Tesfaye');
      const kebede = await bidder(auction, [137], 'Kebede Alemu');
      await bidder(auction, [210], 'Hana Girma');
      await bidder(auction, [210], 'Dawit Mekonnen');

      let announced = 0;
      events.on(DomainEvent.AUCTION_RESULTED, () => {
        announced += 1;
      });

      const run = await results.settleAuction(auction.id);
      expect(run.outcome).toBe('RESULTED');
      expect(announced).toBe(1);

      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stored).toMatchObject({
        winnerUserId: kebede.user.id,
        winningBidId: kebede.bids[0].id,
        winningAmountSantim: 137,
        fallbackRank: 0,
        totalConfirmedBids: 6,
        totalParticipants: 5,
        uniqueAmountCount: 2,
        algorithmVersion: ALGORITHM_VERSION,
      });
      expect(stored.publishedAt).not.toBeNull();

      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'RESULTED',
      );

      // The winner buys the prize for the winning amount plus delivery.
      const order = await prisma.order.findFirstOrThrow({ where: { auctionId: auction.id } });
      expect(order).toMatchObject({
        userId: kebede.user.id,
        bidId: kebede.bids[0].id,
        itemSantim: 137,
        deliveryFeeSantim: 15_000,
        totalSantim: 15_137,
        status: 'AWAITING_PAYMENT',
      });
      // Forty-eight hours by default, counted from the result.
      expect(order.dueAt.getTime()).toBeGreaterThan(Date.now() + 47 * HOUR);

      // Sara's 305 was unique but not the lowest; Abebe's 100 was never unique.
      expect(abebe.bids[0].amountSantim).toBe(100);
      expect(sara.user.id).not.toBe(stored.winnerUserId);

      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: AuditAction.AUCTION_RESULTED },
      });
    });

    it('publishes a hash of exactly the bids it used', async () => {
      const auction = await closedAuction();
      await bidder(auction, [100, 137]);
      await bidder(auction, [100]);

      await results.settleAuction(auction.id);

      const bids = await prisma.bid.findMany({
        where: { auctionId: auction.id, status: 'CONFIRMED' },
        select: { id: true, amountSantim: true },
      });
      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stored.bidSetHash).toBe(bidSetHash(bids));
    });
  });

  describe('the edge cases', () => {
    it('no confirmed bids: NO_WINNER, and no order', async () => {
      const auction = await closedAuction();

      expect((await results.settleAuction(auction.id)).outcome).toBe('NO_WINNER');

      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stored).toMatchObject({
        winnerUserId: null,
        winningAmountSantim: null,
        totalConfirmedBids: 0,
        totalParticipants: 0,
        uniqueAmountCount: 0,
      });
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'NO_WINNER',
      );
      expect(await prisma.order.count({ where: { auctionId: auction.id } })).toBe(0);
    });

    it('every amount bid twice: NO_WINNER', async () => {
      const auction = await closedAuction();
      await bidder(auction, [100, 200]);
      await bidder(auction, [100, 200]);

      expect((await results.settleAuction(auction.id)).outcome).toBe('NO_WINNER');
      expect(
        (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
          .uniqueAmountCount,
      ).toBe(0);
    });

    it('exactly one confirmed bid: that bid wins', async () => {
      const auction = await closedAuction();
      const only = await bidder(auction, [9_999]);

      expect((await results.settleAuction(auction.id)).outcome).toBe('RESULTED');
      expect(
        (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
          .winningAmountSantim,
      ).toBe(9_999);
      expect(
        (await prisma.order.findFirstOrThrow({ where: { auctionId: auction.id } })).userId,
      ).toBe(only.user.id);
    });

    it('one bidder with several unique amounts: only their lowest wins', async () => {
      const auction = await closedAuction();
      const one = await bidder(auction, [137, 250]);
      await bidder(auction, [300]);

      await results.settleAuction(auction.id);

      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stored.winningAmountSantim).toBe(137);
      expect(stored.winningBidId).toBe(one.bids[0].id);
      // All three amounts were unique; the other two still counted as taken.
      expect(stored.uniqueAmountCount).toBe(3);
    });

    it('the lowest unique amount belongs to a suspended bidder: the next one wins', async () => {
      const auction = await closedAuction();
      const suspended = await bidder(auction, [137]);
      const eligible = await bidder(auction, [250]);
      await prisma.user.update({ where: { id: suspended.user.id }, data: { status: 'SUSPENDED' } });

      await results.settleAuction(auction.id);

      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stored.winnerUserId).toBe(eligible.user.id);
      expect(stored.winningAmountSantim).toBe(250);
      // 137 was still unique; being suspended only loses you the right to win.
      expect(stored.uniqueAmountCount).toBe(2);
    });

    it('a bidder with a confirmed fraud flag cannot win', async () => {
      const auction = await closedAuction();
      const flagged = await bidder(auction, [137]);
      const clean = await bidder(auction, [250]);
      await prisma.fraudFlag.create({
        data: {
          userId: flagged.user.id,
          signal: 'MANY_ACCOUNTS_ONE_DEVICE',
          severity: 'HIGH',
          details: {},
          reviewedAt: new Date(),
          outcome: 'CONFIRMED',
        },
      });

      await results.settleAuction(auction.id);

      expect(
        (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
          .winnerUserId,
      ).toBe(clean.user.id);
    });

    it('a flag that was reviewed and cleared costs nothing', async () => {
      const auction = await closedAuction();
      const cleared = await bidder(auction, [137]);
      await bidder(auction, [250]);
      await prisma.fraudFlag.create({
        data: {
          userId: cleared.user.id,
          signal: 'MANY_ACCOUNTS_ONE_DEVICE',
          severity: 'LOW',
          details: {},
          reviewedAt: new Date(),
          outcome: 'CLEARED',
        },
      });

      await results.settleAuction(auction.id);

      expect(
        (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
          .winnerUserId,
      ).toBe(cleared.user.id);
    });

    it('ignores late, expired and refunded bids completely', async () => {
      const auction = await closedAuction();
      const winner = await bidder(auction, [250]);
      const ignored = await bidder(auction, [100]);
      // 100 would have been the lowest unique, had it ever counted.
      await prisma.bid.updateMany({
        where: { userId: ignored.user.id },
        data: { status: 'LATE' },
      });
      const expired = await bidder(auction, [110]);
      await prisma.bid.updateMany({
        where: { userId: expired.user.id },
        data: { status: 'EXPIRED' },
      });
      const refunded = await bidder(auction, [120]);
      await prisma.bid.updateMany({
        where: { userId: refunded.user.id },
        data: { status: 'REFUNDED' },
      });

      await results.settleAuction(auction.id);

      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stored.winnerUserId).toBe(winner.user.id);
      expect(stored.winningAmountSantim).toBe(250);
      expect(stored.totalConfirmedBids).toBe(1);
      expect(stored.totalParticipants).toBe(1);
    });

    it('does nothing to an auction that is not CLOSED', async () => {
      const open = await createAuctionRow(prisma, { status: 'OPEN' });

      expect((await results.settleAuction(open.id)).outcome).toBe('NOT_CLOSED');
      expect(await prisma.auctionResult.count({ where: { auctionId: open.id } })).toBe(0);
    });

    it('does nothing to a cancelled auction', async () => {
      const cancelled = await closedAuction({ status: 'CANCELLED' });

      expect((await results.settleAuction(cancelled.id)).outcome).toBe('NOT_CLOSED');
    });

    it('404s an auction that does not exist', async () => {
      await expect(
        results.settleAuction('00000000-0000-7000-8000-000000000000'),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('settlement', () => {
    it('confirms a payment the provider reports as paid ten seconds before the close', async () => {
      const auction = await closedAuction();
      await bidder(auction, [250]);

      const user = await createBidder(prisma);
      const payment = await createPendingPayment(prisma, {
        userId: user.id,
        auctionId: auction.id,
        amountsSantim: [137],
      });
      // The wallet took the money with ten seconds to spare, and never told us.
      mock.markPaid(payment.txRef, {
        amountSantim: payment.amountSantim,
        paidAt: new Date(auction.closesAt.getTime() - 10_000),
      });

      const run = await results.settleAuction(auction.id);
      expect(run.outcome).toBe('RESULTED');

      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      // Counted, and it wins: 137 is lower than 250.
      expect(stored.winnerUserId).toBe(user.id);
      expect(stored.winningAmountSantim).toBe(137);
      expect(stored.totalConfirmedBids).toBe(2);
    });

    it('does not count a payment the provider confirms after the close', async () => {
      const auction = await closedAuction();
      await bidder(auction, [250]);

      const user = await createBidder(prisma);
      const payment = await createPendingPayment(prisma, {
        userId: user.id,
        auctionId: auction.id,
        amountsSantim: [137],
      });
      mock.markPaid(payment.txRef, {
        amountSantim: payment.amountSantim,
        paidAt: new Date(auction.closesAt.getTime() + 1_000),
      });

      await results.settleAuction(auction.id);

      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stored.winningAmountSantim).toBe(250);
      expect(stored.totalConfirmedBids).toBe(1);
      // One second late is late: the money goes back.
      const late = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(late.status).toBe('REFUND_PENDING');
    });

    it('waits and comes back in five minutes while a payment is unresolved', async () => {
      const auction = await closedAuction();
      await bidder(auction, [250]);
      const user = await createBidder(prisma);
      // The mock wallet has no answer for this reference, so verify says PENDING.
      await createPendingPayment(prisma, {
        userId: user.id,
        auctionId: auction.id,
        amountsSantim: [137],
      });

      const run = await results.settleAuction(auction.id);
      expect(run).toMatchObject({ outcome: 'WAITING_FOR_PAYMENTS', unresolvedPayments: 1 });

      // Nothing is published while a bid might still be valid.
      expect(await prisma.auctionResult.count({ where: { auctionId: auction.id } })).toBe(0);
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'CLOSED',
      );

      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.AUCTION_RESULT, auction.id) },
      });
      expect(job.status).toBe('PENDING');
      expect(job.runAt.getTime()).toBeGreaterThan(Date.now() + (RESULT_RETRY_MINUTES - 1) * MINUTE);
    });

    it('tells staff once the wait has gone on for two hours', async () => {
      // Closed four hours ago, results due three hours ago and still not out.
      const auction = await closedAuction({
        closesAt: new Date(Date.now() - 4 * HOUR),
        resultsAt: new Date(Date.now() - 3 * HOUR),
      });
      const user = await createBidder(prisma);
      await createPendingPayment(prisma, {
        userId: user.id,
        auctionId: auction.id,
        amountsSantim: [137],
      });

      await results.settleAuction(auction.id);

      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: AuditAction.RESULT_OVERDUE },
      });
      expect(entry.after).toMatchObject({ unresolved: 1 });
    });

    it('a forced run publishes without the unresolved payment', async () => {
      const auction = await closedAuction();
      const winner = await bidder(auction, [250]);
      const user = await createBidder(prisma);
      const stranded = await createPendingPayment(prisma, {
        userId: user.id,
        auctionId: auction.id,
        amountsSantim: [137],
      });

      const run = await results.settleAuction(auction.id, { force: true, actorId: null });
      expect(run.outcome).toBe('RESULTED');

      const stored = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stored.winnerUserId).toBe(winner.user.id);
      expect(stored.totalConfirmedBids).toBe(1);

      // The payment is left for reconciliation, which will refund it as late.
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: stranded.id } })).status).toBe(
        'PENDING',
      );
      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: AuditAction.RESULT_FORCED },
      });
    });
  });

  describe('running twice', () => {
    it('two workers at once produce one result and one order', async () => {
      const auction = await closedAuction();
      await bidder(auction, [137]);
      await bidder(auction, [250]);

      let announced = 0;
      events.on(DomainEvent.AUCTION_RESULTED, () => {
        announced += 1;
      });

      const runs = await Promise.all([
        results.settleAuction(auction.id),
        results.settleAuction(auction.id),
      ]);

      expect(runs.filter((run) => run.outcome === 'RESULTED')).toHaveLength(1);
      expect(runs.filter((run) => run.outcome === 'ALREADY_DONE')).toHaveLength(1);
      expect(announced).toBe(1);
      expect(await prisma.auctionResult.count({ where: { auctionId: auction.id } })).toBe(1);
      expect(await prisma.order.count({ where: { auctionId: auction.id } })).toBe(1);
      expect(
        await prisma.auditLog.count({
          where: { entityId: auction.id, action: AuditAction.AUCTION_RESULTED },
        }),
      ).toBe(1);
    });

    it('a second run later finds the auction no longer CLOSED and leaves', async () => {
      const auction = await closedAuction();
      await bidder(auction, [137]);

      const first = await results.settleAuction(auction.id);
      const second = await results.settleAuction(auction.id);

      expect(first.outcome).toBe('RESULTED');
      expect(second.outcome).toBe('ALREADY_DONE');
      expect(await prisma.auctionResult.count({ where: { auctionId: auction.id } })).toBe(1);
      expect(await prisma.order.count({ where: { auctionId: auction.id } })).toBe(1);
    });
  });

  describe('the SQL cross-check', () => {
    it('agrees with the function on a mixed bid set', async () => {
      const auction = await closedAuction();
      await bidder(auction, [100, 137]);
      await bidder(auction, [100, 305]);
      await bidder(auction, [210]);
      await bidder(auction, [210]);

      const bids = await results.confirmedBids(prisma, auction.id);
      const fromSql = await crossCheckWinner(prisma, auction.id);
      const fromTs = computeResult(bids).winner;

      expect(fromSql).toEqual({ amountSantim: fromTs?.amountSantim, bidId: fromTs?.id });
      expect(fromSql?.amountSantim).toBe(137);
    });

    it('agrees that there is no winner when no amount is unique', async () => {
      const auction = await closedAuction();
      await bidder(auction, [100]);
      await bidder(auction, [100]);

      expect(await crossCheckWinner(prisma, auction.id)).toBeNull();
      expect(computeResult(await results.confirmedBids(prisma, auction.id)).winner).toBeNull();
    });

    it('publishes nothing, and alerts staff, when the two answers differ', async () => {
      const auction = await closedAuction();
      const real = await bidder(auction, [137]);
      await bidder(auction, [250]);

      // Stand in for a bug in the computation: hand it a bid set the database does not
      // have, so the two answers cannot agree.
      jest.spyOn(results, 'confirmedBids').mockResolvedValue([
        { id: real.bids[0].id, userId: real.user.id, amountSantim: 999 },
      ]);

      await expect(results.settleAuction(auction.id)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });

      // The auction is untouched and nothing was published.
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'CLOSED',
      );
      expect(await prisma.auctionResult.count({ where: { auctionId: auction.id } })).toBe(0);
      expect(await prisma.order.count({ where: { auctionId: auction.id } })).toBe(0);
      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: AuditAction.RESULT_CROSS_CHECK_FAILED },
      });
    });
  });

  describe('through the cron runner', () => {
    it('runs the auction.result job that B4 queued', async () => {
      const auction = await closedAuction();
      await bidder(auction, [137]);
      const job = await prisma.job.create({
        data: {
          type: JobType.AUCTION_RESULT,
          payload: { auctionId: auction.id },
          runAt: new Date(Date.now() - 1_000),
          uniqueKey: uniqueKeyFor(JobType.AUCTION_RESULT, auction.id),
        },
      });

      const summary = await runner.runOnce();
      expect(summary.jobsFailed).toBe(0);

      expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('DONE');
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'RESULTED',
      );
    });
  });
});
