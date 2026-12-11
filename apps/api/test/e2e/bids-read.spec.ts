import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, signUp, type AuthedSession } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { MockProvider } from '../../src/modules/payments/providers/mock.provider';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { createOpenAuction } from '../factories/auctions';

const MINUTE = 60 * 1000;

describe('reading your own bids (B6)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let payments: PaymentsService;
  let mock: MockProvider;
  let bidder: AuthedSession;
  let other: AuthedSession;
  let auction: Auction;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    payments = app.get(PaymentsService);
    mock = app.get(MockProvider);
    await prisma.truncateAllTables();
    bidder = await signUp(app, prisma, { phone: '0936002001' });
    other = await signUp(app, prisma, { phone: '0936002002' });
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
    mock.clear();
    auction = await createOpenAuction(prisma, {
      minBidSantim: 100,
      maxBidSantim: 10_000,
      entryFeeSantim: 2_000,
    });
  });

  function place(amountsSantim: number[], session: AuthedSession = bidder, auctionId?: string) {
    return asUser(app, session, 'post', `${API}/auctions/${auctionId ?? auction.id}/bids`, {
      amountsSantim,
    });
  }

  describe('GET /auctions/:id/my-bids', () => {
    it('lists only the caller’s bids, sorted by amount', async () => {
      const mine = await place([1_005, 137]).expect(201);
      await place([137], other).expect(201);

      const response = await asUser(app, bidder, 'get', `${API}/auctions/${auction.id}/my-bids`)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');

      expect(response.body.data).toHaveLength(2);
      expect(response.body.data.map((bid: { amountSantim: number }) => bid.amountSantim)).toEqual([
        137, 1_005,
      ]);
      expect(response.body.data[0]).toMatchObject({
        amountSantim: 137,
        status: 'PENDING_PAYMENT',
        // B8 fills this in; until then nobody is told anything about uniqueness.
        feedback: null,
        confirmedAt: null,
        paymentId: mine.body.paymentId,
        paymentStatus: 'PENDING',
      });
    });

    it('shows a bid as confirmed once its payment is verified', async () => {
      const placed = await place([137]).expect(201);
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: placed.body.paymentId },
      });
      mock.markPaid(payment.txRef, { amountSantim: payment.amountSantim, paidAt: new Date() });
      await request(app.getHttpServer()).post(`${API}/mock-pay/${payment.txRef}/pay`).expect(302);

      const response = await asUser(
        app,
        bidder,
        'get',
        `${API}/auctions/${auction.id}/my-bids`,
      ).expect(200);

      expect(response.body.data[0]).toMatchObject({
        status: 'CONFIRMED',
        paymentStatus: 'PAID',
      });
      expect(response.body.data[0].confirmedAt).not.toBeNull();
    });

    it('is an empty list for a bidder who has not bid here', async () => {
      const response = await asUser(
        app,
        other,
        'get',
        `${API}/auctions/${auction.id}/my-bids`,
      ).expect(200);

      expect(response.body).toEqual({ data: [] });
    });

    it('404s an auction that does not exist', async () => {
      await asUser(
        app,
        bidder,
        'get',
        `${API}/auctions/00000000-0000-7000-8000-000000000000/my-bids`,
      ).expect(404);
    });

    it('needs a session', async () => {
      await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/my-bids`)
        .expect(401);
    });
  });

  describe('GET /me/bids', () => {
    it('groups the caller’s bids by auction, with the auction’s own details', async () => {
      await place([137, 250]).expect(201);

      const response = await asUser(app, bidder, 'get', `${API}/me/bids`).expect(200);

      expect(response.body.data).toHaveLength(1);
      expect(response.body.data[0].auction).toMatchObject({
        id: auction.id,
        slug: auction.slug,
        titleEn: auction.titleEn,
        status: 'OPEN',
        closesAt: auction.closesAt.toISOString(),
      });
      expect(response.body.data[0].bids.map((bid: { amountSantim: number }) => bid.amountSantim)).toEqual(
        [137, 250],
      );
      expect(response.body.meta).toEqual({ nextCursor: null, count: 1 });
    });

    it('separates the active tab from the past one', async () => {
      await place([137]).expect(201);

      const ended = await createOpenAuction(prisma, {
        status: 'RESULTED',
        minBidSantim: 100,
        maxBidSantim: 10_000,
      });
      // The auction has since been resulted, so the bid belongs to the past tab.
      const placedThere = await place([250], bidder, ended.id).catch(() => null);
      expect(placedThere?.status).toBe(409);

      // A bid placed while it was open, written as the earlier payment would have.
      const payment = await prisma.payment.create({
        data: {
          userId: bidder.userId,
          purpose: 'ENTRY_FEE',
          provider: 'MOCK',
          amountSantim: 2_000,
          status: 'PAID',
          txRef: `test-${ended.id}`,
          paidAt: new Date(),
          expiresAt: new Date(Date.now() + MINUTE),
        },
      });
      await prisma.bid.create({
        data: {
          auctionId: ended.id,
          userId: bidder.userId,
          amountSantim: 250,
          status: 'CONFIRMED',
          paymentId: payment.id,
          confirmedAt: new Date(),
        },
      });

      const active = await asUser(app, bidder, 'get', `${API}/me/bids?tab=active`).expect(200);
      expect(active.body.data.map((row: { id: string }) => row.id)).toEqual([auction.id]);

      const past = await asUser(app, bidder, 'get', `${API}/me/bids?tab=past`).expect(200);
      expect(past.body.data.map((row: { id: string }) => row.id)).toEqual([ended.id]);
      expect(past.body.data[0].bids[0]).toMatchObject({ amountSantim: 250, status: 'CONFIRMED' });
    });

    it('still counts a closed auction as active: the results are not out yet', async () => {
      await place([137]).expect(201);
      await prisma.auction.update({ where: { id: auction.id }, data: { status: 'CLOSED' } });

      const active = await asUser(app, bidder, 'get', `${API}/me/bids?tab=active`).expect(200);
      expect(active.body.data).toHaveLength(1);
    });

    it('pages without repeating or skipping an auction', async () => {
      const auctions = [auction];
      for (let index = 0; index < 2; index += 1) {
        auctions.push(
          await createOpenAuction(prisma, {
            minBidSantim: 100,
            maxBidSantim: 10_000,
            closesAt: new Date(Date.now() + (index + 2) * 60 * MINUTE),
            resultsAt: new Date(Date.now() + (index + 3) * 60 * MINUTE),
          }),
        );
      }
      for (const row of auctions) await place([137], bidder, row.id).expect(201);

      const first = await asUser(app, bidder, 'get', `${API}/me/bids?limit=2`).expect(200);
      expect(first.body.data).toHaveLength(2);
      expect(first.body.meta.nextCursor).not.toBeNull();

      const second = await asUser(
        app,
        bidder,
        'get',
        `${API}/me/bids?limit=2&cursor=${first.body.meta.nextCursor}`,
      ).expect(200);

      const seen = [...first.body.data, ...second.body.data].map((row: { id: string }) => row.id);
      expect(new Set(seen).size).toBe(3);
    });

    it('shows a bidder nothing of anybody else’s', async () => {
      await place([137]).expect(201);

      const response = await asUser(app, other, 'get', `${API}/me/bids`).expect(200);
      expect(response.body.data).toEqual([]);
    });

    it('refuses an unknown tab', async () => {
      await asUser(app, bidder, 'get', `${API}/me/bids?tab=everything`).expect(400);
    });
  });

  describe('POST /payments/:id/cancel', () => {
    it('expires an unpaid checkout so the amounts can be bid again', async () => {
      const placed = await place([137]).expect(201);

      const response = await asUser(
        app,
        bidder,
        'post',
        `${API}/payments/${placed.body.paymentId}/cancel`,
      ).expect(200);

      expect(response.body).toMatchObject({ status: 'EXPIRED' });
      expect(response.body.bids[0].status).toBe('EXPIRED');

      // The deadline job is pointless now, and the amount is free.
      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.PAYMENT_EXPIRE, placed.body.paymentId) },
      });
      expect(job.status).toBe('DONE');
      await place([137]).expect(201);
    });

    it('keeps the bids of somebody who paid and then pressed cancel', async () => {
      const placed = await place([137]).expect(201);
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: placed.body.paymentId },
      });
      // The wallet took the money; the bidder is only impatient.
      mock.markPaid(payment.txRef, { amountSantim: payment.amountSantim, paidAt: new Date() });

      const response = await asUser(
        app,
        bidder,
        'post',
        `${API}/payments/${payment.id}/cancel`,
      ).expect(200);

      expect(response.body.status).toBe('PAID');
      expect(response.body.bids[0].status).toBe('CONFIRMED');
    });

    it('leaves an already settled payment alone', async () => {
      const placed = await place([137]).expect(201);
      await payments.expire(placed.body.paymentId);

      const response = await asUser(
        app,
        bidder,
        'post',
        `${API}/payments/${placed.body.paymentId}/cancel`,
      ).expect(200);
      expect(response.body.status).toBe('EXPIRED');
    });

    it('tells a stranger nothing', async () => {
      const placed = await place([137]).expect(201);

      await asUser(
        app,
        other,
        'post',
        `${API}/payments/${placed.body.paymentId}/cancel`,
      ).expect(404);

      expect(
        (await prisma.payment.findUniqueOrThrow({ where: { id: placed.body.paymentId } })).status,
      ).toBe('PENDING');
    });
  });
});
