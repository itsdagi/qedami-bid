import request from 'supertest';
import type { Auction, Order } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, signUp, type AuthedSession } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { AppConfigService } from '../../src/config';
import { DomainEvent, DomainEvents } from '../../src/common/domain-events';
import { AuditAction } from '../../src/modules/audit';
import { JobRunner, JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { MockProvider } from '../../src/modules/payments';
import { OrdersService } from '../../src/modules/orders';
import { ResultsService } from '../../src/modules/results';
import { createAuctionRow, createPaidBid } from '../factories/auctions';
import { createBidder } from '../factories/payments';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const ADDRESS = {
  recipientName: 'Kebede Alemu',
  recipientPhone: '0911234567',
  city: 'Addis Ababa',
  subCity: 'Bole',
  addressLine: 'Woreda 03, house 142',
};

describe('forfeit and fallback (B9)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let orders: OrdersService;
  let results: ResultsService;
  let runner: JobRunner;
  let mock: MockProvider;
  let events: DomainEvents;
  let fallbackMax: number;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    orders = app.get(OrdersService);
    results = app.get(ResultsService);
    runner = app.get(JobRunner);
    mock = app.get(MockProvider);
    events = app.get(DomainEvents);
    fallbackMax = app.get(AppConfigService).get('WINNER_FALLBACK_MAX');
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
  });

  async function closedAuction(): Promise<Auction> {
    const closesAt = new Date(Date.now() - HOUR);
    return createAuctionRow(prisma, {
      status: 'CLOSED',
      startsAt: new Date(closesAt.getTime() - 24 * HOUR),
      closesAt,
      resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      deliveryFeeSantim: 15_000,
    });
  }

  /**
   * Three unique bids, resulted: A at 100 wins, then B at 150, then C at 200 — exactly
   * the queue the acceptance criterion describes.
   */
  async function threeUniqueBids() {
    const auction = await closedAuction();
    const bidders = [];

    for (const amountSantim of [100, 150, 200]) {
      const user = await createBidder(prisma);
      await createPaidBid(prisma, { auctionId: auction.id, userId: user.id, amountSantim });
      bidders.push({ user, amountSantim });
    }

    await results.settleAuction(auction.id);
    const order = await prisma.order.findFirstOrThrow({ where: { auctionId: auction.id } });

    return { auction, bidders, order };
  }

  /** The deadline has passed without payment. */
  async function overdue(order: Order): Promise<Order> {
    return prisma.order.update({
      where: { id: order.id },
      data: { dueAt: new Date(Date.now() - MINUTE) },
    });
  }

  describe('a winner who does not pay', () => {
    it('loses the prize to the next lowest unique bid, with a fresh 48 hours', async () => {
      const { auction, bidders, order } = await threeUniqueBids();
      expect(fallbackMax).toBeGreaterThan(0);

      let changed = 0;
      events.on(DomainEvent.WINNER_CHANGED, () => {
        changed += 1;
      });

      await overdue(order);
      const outcome = await orders.expire(order.id);

      expect(outcome.outcome).toBe('FORFEITED');
      expect(outcome.fallbackOrderId).toBeDefined();
      expect(changed).toBe(1);

      // A's order is gone; B has one of their own.
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
        'FORFEITED',
      );
      const fallback = await prisma.order.findUniqueOrThrow({
        where: { id: outcome.fallbackOrderId as string },
      });
      expect(fallback).toMatchObject({
        userId: bidders[1].user.id,
        itemSantim: 150,
        deliveryFeeSantim: 15_000,
        totalSantim: 15_150,
        status: 'AWAITING_PAYMENT',
      });
      expect(fallback.dueAt.getTime()).toBeGreaterThan(Date.now() + 47 * HOUR);

      // The published result now names B, at rank 1.
      const result = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(result).toMatchObject({
        winnerUserId: bidders[1].user.id,
        winningAmountSantim: 150,
        fallbackRank: 1,
      });
      // The auction is still RESULTED: somebody may yet pay for it.
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'RESULTED',
      );

      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: order.id, action: AuditAction.ORDER_FORFEITED },
      });
      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: AuditAction.WINNER_FALLBACK },
      });
    });

    it('queues the new winner’s deadline too', async () => {
      const { order } = await threeUniqueBids();
      await overdue(order);

      const outcome = await orders.expire(order.id);

      const job = await prisma.job.findUniqueOrThrow({
        where: {
          uniqueKey: uniqueKeyFor(JobType.ORDER_EXPIRE, outcome.fallbackOrderId as string),
        },
      });
      expect(job.status).toBe('PENDING');
    });

    it('never offers the prize back to somebody who already let it go', async () => {
      const { auction, bidders, order } = await threeUniqueBids();

      // A holds a second unique amount as well, above B's.
      await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: bidders[0].user.id,
        amountSantim: 175,
      });
      await overdue(order);

      const outcome = await orders.expire(order.id);

      // 175 is A's and A has forfeited, so it is B's 150 that wins, not A's 175.
      const fallback = await prisma.order.findUniqueOrThrow({
        where: { id: outcome.fallbackOrderId as string },
      });
      expect(fallback.userId).toBe(bidders[1].user.id);
      expect(fallback.itemSantim).toBe(150);
    });

    it('passes it on again when the second winner does not pay either', async () => {
      const { auction, bidders, order } = await threeUniqueBids();
      await overdue(order);

      const first = await orders.expire(order.id);
      const second = await prisma.order.findUniqueOrThrow({
        where: { id: first.fallbackOrderId as string },
      });
      await overdue(second);
      const next = await orders.expire(second.id);

      if (fallbackMax >= 2) {
        const third = await prisma.order.findUniqueOrThrow({
          where: { id: next.fallbackOrderId as string },
        });
        expect(third.userId).toBe(bidders[2].user.id);
        expect(third.itemSantim).toBe(200);
        expect(
          (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
            .fallbackRank,
        ).toBe(2);
      } else {
        expect(next.auctionStatus).toBe('UNCLAIMED');
      }
    });

    it('stops offering it once WINNER_FALLBACK_MAX is reached', async () => {
      const { auction, order } = await threeUniqueBids();
      // Pretend the prize has already been round the houses as far as it may go.
      await prisma.auctionResult.update({
        where: { auctionId: auction.id },
        data: { fallbackRank: fallbackMax },
      });
      await overdue(order);

      let unclaimed = 0;
      events.on(DomainEvent.AUCTION_UNCLAIMED, () => {
        unclaimed += 1;
      });

      const outcome = await orders.expire(order.id);

      expect(outcome).toMatchObject({ outcome: 'FORFEITED', auctionStatus: 'UNCLAIMED' });
      expect(outcome.fallbackOrderId).toBeUndefined();
      expect(unclaimed).toBe(1);
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'UNCLAIMED',
      );
      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: AuditAction.AUCTION_UNCLAIMED },
      });
    });

    it('with WINNER_FALLBACK_MAX at zero, a forfeit ends the auction UNCLAIMED', async () => {
      const { auction, order } = await threeUniqueBids();
      await overdue(order);

      // The criterion names the setting, so the setting is what this test changes.
      const config = app.get(AppConfigService);
      const real = config.get.bind(config);
      jest
        .spyOn(config, 'get')
        .mockImplementation((key) => (key === 'WINNER_FALLBACK_MAX' ? 0 : real(key)));

      try {
        const outcome = await orders.expire(order.id);

        expect(outcome).toMatchObject({ outcome: 'FORFEITED', auctionStatus: 'UNCLAIMED' });
        expect(outcome.fallbackOrderId).toBeUndefined();
        expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
          'UNCLAIMED',
        );
        // 150 and 200 were still unique, and nobody was offered either.
        expect(await prisma.order.count({ where: { auctionId: auction.id } })).toBe(1);
      } finally {
        jest.restoreAllMocks();
      }
    });

    it('leaves the auction UNCLAIMED when there is nobody else to ask', async () => {
      const auction = await closedAuction();
      const only = await createBidder(prisma);
      await createPaidBid(prisma, { auctionId: auction.id, userId: only.id, amountSantim: 137 });
      await results.settleAuction(auction.id);
      const order = await prisma.order.findFirstOrThrow({ where: { auctionId: auction.id } });
      await overdue(order);

      const outcome = await orders.expire(order.id);

      expect(outcome.auctionStatus).toBe('UNCLAIMED');
      expect(await prisma.order.count({ where: { auctionId: auction.id } })).toBe(1);
    });
  });

  describe('a winner who did pay', () => {
    it('is never forfeited, even when the news arrives after the deadline', async () => {
      const { auction, bidders, order } = await threeUniqueBids();
      const session = await signUp(app, prisma, { phone: '0943001001' });
      // Move the order to a signed-in account so the real checkout can be used.
      await prisma.order.update({ where: { id: order.id }, data: { userId: session.userId } });

      await asUser(app, session, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      const checkout = await asUser(
        app,
        session,
        'post',
        `${API}/orders/${order.id}/pay`,
        {},
      ).expect(201);

      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: checkout.body.paymentId },
      });
      // Paid two minutes before the deadline; the webhook never arrived.
      mock.markPaid(payment.txRef, {
        amountSantim: payment.amountSantim,
        paidAt: new Date(Date.now() - 2 * MINUTE),
      });
      await overdue(order);

      const outcome = await orders.expire(order.id);

      expect(outcome.outcome).toBe('PAID');
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
        'PAID',
      );
      // Nobody else is offered a prize that has been paid for.
      expect(await prisma.order.count({ where: { auctionId: auction.id } })).toBe(1);
      expect(
        (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
          .fallbackRank,
      ).toBe(0);
      expect(bidders[1].user.id).toBeDefined();
    });

    it('does nothing to an order that is already settled', async () => {
      const { order } = await threeUniqueBids();
      await prisma.order.update({ where: { id: order.id }, data: { status: 'PAID' } });

      expect(await orders.expire(order.id)).toEqual({
        orderId: order.id,
        outcome: 'ALREADY_SETTLED',
      });
    });

    it('does nothing twice to an order that was already forfeited', async () => {
      const { order } = await threeUniqueBids();
      await overdue(order);

      const first = await orders.expire(order.id);
      const second = await orders.expire(order.id);

      expect(first.outcome).toBe('FORFEITED');
      expect(second.outcome).toBe('ALREADY_SETTLED');
      // One fallback order, not two.
      expect(
        await prisma.order.count({ where: { status: 'AWAITING_PAYMENT' } }),
      ).toBe(1);
    });
  });

  describe('through the cron runner', () => {
    it('forfeits and passes the prize on when the job falls due', async () => {
      const { bidders, order } = await threeUniqueBids();
      await overdue(order);
      // B7 queued this job at the original `dueAt`; move it to now.
      await prisma.job.update({
        where: { uniqueKey: uniqueKeyFor(JobType.ORDER_EXPIRE, order.id) },
        data: { runAt: new Date(Date.now() - 1_000) },
      });

      const summary = await runner.runOnce();
      expect(summary.jobsFailed).toBe(0);

      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
        'FORFEITED',
      );
      const fallback = await prisma.order.findFirstOrThrow({
        where: { status: 'AWAITING_PAYMENT' },
      });
      expect(fallback.userId).toBe(bidders[1].user.id);
    });
  });

  describe('the published result keeps up', () => {
    it('shows the new winner and the fallback rank', async () => {
      const { auction, bidders, order } = await threeUniqueBids();
      await overdue(order);
      await orders.expire(order.id);

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results`)
        .expect(200);

      expect(response.body.winningAmountSantim).toBe(150);
      const winner = await prisma.user.findUniqueOrThrow({ where: { id: bidders[1].user.id } });
      expect(response.body.winner.displayName).toBe(`${winner.fullName.split(' ')[0]} B.`);
      // The totals are the auction's, and they have not changed.
      expect(response.body.totalConfirmedBids).toBe(3);
    });
  });
});
