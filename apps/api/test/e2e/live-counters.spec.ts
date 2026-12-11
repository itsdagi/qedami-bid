import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { LiveCountersService } from '../../src/modules/live';
import { PaymentVerificationService, PaymentsService } from '../../src/modules/payments';
import { createOpenAuction } from '../factories/auctions';
import { createBidder, createPendingPayment } from '../factories/payments';

describe('live counters (B8)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let counters: LiveCountersService;
  let verification: PaymentVerificationService;
  let payments: PaymentsService;
  let auction: Auction;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    counters = app.get(LiveCountersService);
    verification = app.get(PaymentVerificationService);
    payments = app.get(PaymentsService);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    await prisma.paymentEvent.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.auctionAmount.deleteMany({});
    await prisma.auctionStats.deleteMany({});
    await prisma.auction.deleteMany({});
    auction = await createOpenAuction(prisma, {
      minBidSantim: 1,
      maxBidSantim: 10_000,
      entryFeeSantim: 2_000,
    });
  });

  /** A bidder whose amounts are confirmed exactly as a paid checkout would confirm them. */
  async function confirm(amounts: number[], auctionId = auction.id) {
    const user = await createBidder(prisma);
    const payment = await createPendingPayment(prisma, {
      userId: user.id,
      auctionId,
      amountsSantim: amounts,
    });

    await verification.applyVerifiedStatus(payment.id, {
      status: 'PAID',
      amountSantim: payment.amountSantim,
      paidAt: new Date(),
    });

    return { user, payment };
  }

  /** What a fresh count from `Bid` says, which the counters must always match. */
  async function freshCounts(auctionId = auction.id) {
    const rows = await prisma.$queryRaw<{ amountSantim: number; count: bigint }[]>`
      SELECT "amountSantim", COUNT(*) AS count FROM "Bid"
      WHERE "auctionId" = ${auctionId}::uuid AND status = 'CONFIRMED'
      GROUP BY "amountSantim" ORDER BY "amountSantim"
    `;
    return rows.map((row) => ({ amountSantim: Number(row.amountSantim), count: Number(row.count) }));
  }

  describe('what a bidder is told about their own bids', () => {
    it('is LOWEST_UNIQUE for the only bid at the lowest amount, then NOT_UNIQUE when it is matched', async () => {
      const first = await confirm([137]);

      let feedback = await counters.feedbackFor(auction.id, first.user.id);
      expect([...feedback.values()]).toEqual(['LOWEST_UNIQUE']);

      // Somebody else bids 137 too: now neither of them has a unique amount.
      const second = await confirm([137]);

      feedback = await counters.feedbackFor(auction.id, first.user.id);
      expect([...feedback.values()]).toEqual(['NOT_UNIQUE']);
      feedback = await counters.feedbackFor(auction.id, second.user.id);
      expect([...feedback.values()]).toEqual(['NOT_UNIQUE']);

      expect(await counters.lowestUniqueAmount(auction.id)).toBeNull();
    });

    it('promotes the next unique amount when the lowest one is matched', async () => {
      const low = await confirm([100]);
      const high = await confirm([150]);

      // 100 and 150 are both unique, so only the 100 holder is in front.
      expect([...(await counters.feedbackFor(auction.id, low.user.id)).values()]).toEqual([
        'LOWEST_UNIQUE',
      ]);
      expect([...(await counters.feedbackFor(auction.id, high.user.id)).values()]).toEqual([
        'UNIQUE',
      ]);

      await confirm([100]);

      // 100 is gone, so the 150 holder is now the lowest unique bid in the auction.
      expect([...(await counters.feedbackFor(auction.id, high.user.id)).values()]).toEqual([
        'LOWEST_UNIQUE',
      ]);
      expect(await counters.lowestUniqueAmount(auction.id)).toBe(150);
    });

    it('says a word about each of one bidder’s several bids', async () => {
      const mine = await confirm([100, 200, 300]);
      await confirm([200]);

      const feedback = await counters.feedbackFor(auction.id, mine.user.id);
      const bids = await prisma.bid.findMany({
        where: { userId: mine.user.id },
        orderBy: { amountSantim: 'asc' },
      });

      expect(bids.map((bid) => feedback.get(bid.id))).toEqual([
        'LOWEST_UNIQUE',
        'NOT_UNIQUE',
        'UNIQUE',
      ]);
    });

    it('says nothing about a bid that is not confirmed', async () => {
      const user = await createBidder(prisma);
      await createPendingPayment(prisma, {
        userId: user.id,
        auctionId: auction.id,
        amountsSantim: [137],
      });

      expect(await counters.feedbackFor(auction.id, user.id)).toEqual(new Map());
    });
  });

  describe('the totals', () => {
    it('counts bids and bidders as they are confirmed', async () => {
      expect(await counters.countersFor(auction.id)).toEqual({
        totalConfirmedBids: 0,
        participantCount: 0,
        version: 0,
      });

      await confirm([100, 200]);
      let live = await counters.countersFor(auction.id);
      expect(live).toMatchObject({ totalConfirmedBids: 2, participantCount: 1 });
      expect(live.version).toBeGreaterThan(0);

      await confirm([300]);
      live = await counters.countersFor(auction.id);
      expect(live).toMatchObject({ totalConfirmedBids: 3, participantCount: 2 });
    });

    it('counts one bidder once, however many bids they confirm', async () => {
      const user = await createBidder(prisma);

      for (const amountSantim of [100, 200, 300]) {
        const payment = await createPendingPayment(prisma, {
          userId: user.id,
          auctionId: auction.id,
          amountsSantim: [amountSantim],
        });
        await verification.applyVerifiedStatus(payment.id, {
          status: 'PAID',
          amountSantim: payment.amountSantim,
          paidAt: new Date(),
        });
      }

      expect(await counters.countersFor(auction.id)).toMatchObject({
        totalConfirmedBids: 3,
        participantCount: 1,
      });
    });

    it('moves the version on every change, so a poller notices', async () => {
      const before = (await counters.countersFor(auction.id)).version;
      await confirm([137]);
      const after = (await counters.countersFor(auction.id)).version;

      expect(after).toBeGreaterThan(before);
    });

    it('gives a counter back when a bid stops counting', async () => {
      const refunded = await confirm([137]);
      await confirm([250]);

      // A refund is the one thing that takes a confirmed bid away again (B5).
      await payments.refund(refunded.payment.id, 'AUCTION_CANCELLED');

      expect(await counters.countersFor(auction.id)).toMatchObject({
        totalConfirmedBids: 1,
        participantCount: 1,
      });
      expect(await counters.amountCounts(auction.id)).toEqual([
        { amountSantim: 137, count: 0 },
        { amountSantim: 250, count: 1 },
      ]);
      // 137 is free again, so the 250 holder is now the lowest unique.
      expect(await counters.lowestUniqueAmount(auction.id)).toBe(250);
    });
  });

  describe('under load', () => {
    it('fifty confirmations at once leave the counters equal to a fresh count', async () => {
      const bidders = await Promise.all(
        Array.from({ length: 10 }, () => createBidder(prisma)),
      );

      // Five amounts each from a narrow range, so plenty of them collide.
      const prepared = [];
      for (const [index, user] of bidders.entries()) {
        const amounts = [0, 1, 2, 3, 4].map((offset) => 100 + ((index * 7 + offset * 3) % 17));
        const unique = [...new Set(amounts)];
        const payment = await createPendingPayment(prisma, {
          userId: user.id,
          auctionId: auction.id,
          amountsSantim: unique,
        });
        prepared.push(payment);
      }

      await Promise.all(
        prepared.map((payment) =>
          verification.applyVerifiedStatus(payment.id, {
            status: 'PAID',
            amountSantim: payment.amountSantim,
            paidAt: new Date(),
          }),
        ),
      );

      const confirmed = await prisma.bid.count({
        where: { auctionId: auction.id, status: 'CONFIRMED' },
      });
      expect(confirmed).toBeGreaterThanOrEqual(40);

      // The whole point of the row lock in the upsert: no confirmation is lost.
      expect(await counters.amountCounts(auction.id)).toEqual(await freshCounts());
      expect(await counters.countersFor(auction.id)).toMatchObject({
        totalConfirmedBids: confirmed,
        participantCount: 10,
      });
    });
  });

  describe('rebuild', () => {
    it('gives the same numbers as the live tables', async () => {
      await confirm([100, 200]);
      await confirm([200, 300]);
      await confirm([400]);

      const live = await counters.countersFor(auction.id);
      const amounts = await counters.amountCounts(auction.id);

      const rebuilt = await counters.rebuild(auction.id);

      expect(rebuilt.totalConfirmedBids).toBe(live.totalConfirmedBids);
      expect(rebuilt.participantCount).toBe(live.participantCount);
      expect(await counters.amountCounts(auction.id)).toEqual(amounts);
      expect(await counters.amountCounts(auction.id)).toEqual(await freshCounts());
      // A rebuild is a change a poller must notice, even when nothing moved.
      expect(rebuilt.version).toBeGreaterThan(live.version);
    });

    it('repairs counters somebody has corrupted', async () => {
      await confirm([100, 200]);
      await confirm([200]);

      // Pretend a bad migration or a hand-written UPDATE went through.
      await prisma.auctionAmount.deleteMany({ where: { auctionId: auction.id } });
      await prisma.auctionStats.update({
        where: { auctionId: auction.id },
        data: { totalConfirmedBids: 99, participantCount: 99 },
      });

      const rebuilt = await counters.rebuild(auction.id);

      expect(rebuilt).toMatchObject({ totalConfirmedBids: 3, participantCount: 2 });
      expect(await counters.amountCounts(auction.id)).toEqual(await freshCounts());
    });

    it('empties the counters of an auction whose bids all went away', async () => {
      await confirm([100]);
      await prisma.bid.updateMany({ where: { auctionId: auction.id }, data: { status: 'EXPIRED' } });

      expect(await counters.rebuild(auction.id)).toMatchObject({
        totalConfirmedBids: 0,
        participantCount: 0,
      });
      expect(await counters.amountCounts(auction.id)).toEqual([]);
    });

    it('counts nothing for an auction nobody bid on', async () => {
      const quiet = await createOpenAuction(prisma);

      expect(await counters.rebuild(quiet.id)).toMatchObject({
        totalConfirmedBids: 0,
        participantCount: 0,
        version: 1,
      });
    });
  });
});
