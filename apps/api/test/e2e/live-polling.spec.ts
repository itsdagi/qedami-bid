import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, signUp, signUpAdmin, type AuthedSession } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { LIVE_CACHE_SECONDS, LiveCountersService } from '../../src/modules/live';
import { PaymentVerificationService } from '../../src/modules/payments';
import { ResultsService } from '../../src/modules/results';
import { createAuctionRow, createOpenAuction, createPaidBid } from '../factories/auctions';
import { createBidder, createPendingPayment } from '../factories/payments';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('polling endpoints (B8)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let counters: LiveCountersService;
  let verification: PaymentVerificationService;
  let results: ResultsService;
  let bidder: AuthedSession;
  let admin: AuthedSession;
  let auction: Auction;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    counters = app.get(LiveCountersService);
    verification = app.get(PaymentVerificationService);
    results = app.get(ResultsService);
    await prisma.truncateAllTables();
    bidder = await signUp(app, prisma, { phone: '0940001001' });
    admin = await signUpAdmin(app, prisma, '0940001002');
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    await prisma.order.deleteMany({});
    await prisma.auctionResult.deleteMany({});
    await prisma.paymentEvent.deleteMany({});
    await prisma.notification.deleteMany({});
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

  /** Confirm amounts for a bidder, as a paid checkout would. */
  async function confirm(amounts: number[], userId?: string, auctionId = auction.id) {
    const user = userId ? { id: userId } : await createBidder(prisma);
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
    return user;
  }

  describe('GET /auctions/:id/live', () => {
    it('reports the counters, the times and the server clock', async () => {
      await confirm([137]);

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/live`)
        .expect(200)
        .expect('Cache-Control', `public, max-age=${LIVE_CACHE_SECONDS}`);

      expect(response.body).toMatchObject({
        status: 'OPEN',
        closesAt: auction.closesAt.toISOString(),
        resultsAt: auction.resultsAt.toISOString(),
        totalConfirmedBids: 1,
        participantCount: 1,
      });
      expect(response.body.version).toBeGreaterThan(0);
      expect(Date.parse(response.body.serverTime)).toBeGreaterThan(Date.now() - MINUTE);
      expect(response.headers.etag).toMatch(/^W\//);
      // Nobody's amounts, and nobody's name.
      expect(JSON.stringify(response.body)).not.toContain('137');
    });

    it('needs no login: anybody watching can see the counts', async () => {
      await request(app.getHttpServer()).get(`${API}/auctions/${auction.id}/live`).expect(200);
    });

    it('answers 304 until another bid is confirmed', async () => {
      const first = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/live`)
        .expect(200);
      const etag = first.headers.etag;

      const again = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/live`)
        .set('If-None-Match', etag)
        .expect(304);
      expect(again.text).toBe('');
      expect(again.headers.etag).toBe(etag);

      await confirm([137]);

      const changed = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/live`)
        .set('If-None-Match', etag)
        .expect(200);
      expect(changed.body.totalConfirmedBids).toBe(1);
      expect(changed.headers.etag).not.toBe(etag);
    });

    it('answers 304 again once the client catches up', async () => {
      await confirm([137]);
      const fresh = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/live`)
        .expect(200);

      await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/live`)
        .set('If-None-Match', fresh.headers.etag)
        .expect(304);
    });

    it('reports an auction one second past its close as CLOSED', async () => {
      // Cron will catch up within the minute; until then the stored status is a lie.
      const ending = await createOpenAuction(prisma, {
        closesAt: new Date(Date.now() - 1_000),
        resultsAt: new Date(Date.now() + 30 * MINUTE),
      });
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: ending.id } })).status).toBe(
        'OPEN',
      );

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${ending.id}/live`)
        .expect(200);

      expect(response.body.status).toBe('CLOSED');
    });

    it('changes its ETag when the status changes, not only the counters', async () => {
      const first = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/live`)
        .expect(200);

      await prisma.auction.update({ where: { id: auction.id }, data: { status: 'CLOSED' } });

      const second = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/live`)
        .set('If-None-Match', first.headers.etag)
        .expect(200);
      expect(second.body.status).toBe('CLOSED');
    });

    it('404s an auction that does not exist', async () => {
      await request(app.getHttpServer())
        .get(`${API}/auctions/00000000-0000-7000-8000-000000000000/live`)
        .expect(404);
    });
  });

  describe('GET /auctions/:id/my-bids', () => {
    it('tells a bidder where each of their own bids stands', async () => {
      await confirm([100], bidder.userId);
      await confirm([200], bidder.userId);
      await confirm([200]);

      const response = await asUser(app, bidder, 'get', `${API}/auctions/${auction.id}/my-bids`)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');

      expect(
        response.body.data.map((bid: { amountSantim: number; feedback: string }) => [
          bid.amountSantim,
          bid.feedback,
        ]),
      ).toEqual([
        [100, 'LOWEST_UNIQUE'],
        [200, 'NOT_UNIQUE'],
      ]);
      expect(response.headers.etag).toMatch(/^W\//);
    });

    it('answers 304 until something about the caller’s bids could have changed', async () => {
      await confirm([100], bidder.userId);

      const first = await asUser(
        app,
        bidder,
        'get',
        `${API}/auctions/${auction.id}/my-bids`,
      ).expect(200);

      await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/my-bids`)
        .set('Cookie', bidder.cookies)
        .set('If-None-Match', first.headers.etag)
        .expect(304);

      // Somebody else taking 100 changes what this bidder is told.
      await confirm([100]);

      const changed = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/my-bids`)
        .set('Cookie', bidder.cookies)
        .set('If-None-Match', first.headers.etag)
        .expect(200);
      expect(changed.body.data[0].feedback).toBe('NOT_UNIQUE');
    });

    it('tells a BLIND auction’s bidders nothing about uniqueness', async () => {
      const blind = await createOpenAuction(prisma, {
        minBidSantim: 1,
        maxBidSantim: 10_000,
        feedbackMode: 'BLIND',
      });
      await confirm([100], bidder.userId, blind.id);

      const response = await asUser(
        app,
        bidder,
        'get',
        `${API}/auctions/${blind.id}/my-bids`,
      ).expect(200);

      expect(response.body.data[0]).toMatchObject({ status: 'CONFIRMED', feedback: null });
    });

    it('gives a BLIND auction’s bidders their outcome once the result is out', async () => {
      const closesAt = new Date(Date.now() - HOUR);
      const blind = await createAuctionRow(prisma, {
        status: 'CLOSED',
        feedbackMode: 'BLIND',
        startsAt: new Date(closesAt.getTime() - 24 * HOUR),
        closesAt,
        resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      });
      await createPaidBid(prisma, {
        auctionId: blind.id,
        userId: bidder.userId,
        amountSantim: 137,
      });
      await results.settleAuction(blind.id);

      const response = await asUser(
        app,
        bidder,
        'get',
        `${API}/auctions/${blind.id}/my-bids`,
      ).expect(200);

      expect(response.body.data[0]).toMatchObject({ feedback: null, outcome: 'WON' });
    });

    it('stops giving live feedback once the result is out', async () => {
      const closesAt = new Date(Date.now() - HOUR);
      const resulted = await createAuctionRow(prisma, {
        status: 'CLOSED',
        startsAt: new Date(closesAt.getTime() - 24 * HOUR),
        closesAt,
        resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      });
      await createPaidBid(prisma, {
        auctionId: resulted.id,
        userId: bidder.userId,
        amountSantim: 137,
      });
      await results.settleAuction(resulted.id);

      const response = await asUser(
        app,
        bidder,
        'get',
        `${API}/auctions/${resulted.id}/my-bids`,
      ).expect(200);

      // `outcome` is the final word from here on; `feedback` was only ever a guess.
      expect(response.body.data[0]).toMatchObject({ feedback: null, outcome: 'WON' });
    });
  });

  describe('GET /me/summary', () => {
    it('counts what the signed-in header needs', async () => {
      await createPendingPayment(prisma, {
        userId: bidder.userId,
        auctionId: auction.id,
        amountsSantim: [137],
      });
      // Earlier cases settle auctions, which now really does notify this bidder.
      await prisma.notification.deleteMany({ where: { userId: bidder.userId } });
      await prisma.notification.createMany({
        data: [
          { userId: bidder.userId, channel: 'IN_APP', template: 'BIDS_CONFIRMED', data: {} },
          { userId: bidder.userId, channel: 'IN_APP', template: 'BIDS_CONFIRMED', data: {} },
        ],
      });

      const response = await asUser(app, bidder, 'get', `${API}/me/summary`).expect(200);

      expect(response.body).toMatchObject({
        unreadNotifications: 2,
        pendingPayments: 1,
        winnerOrder: null,
        canBid: true,
        canBidReason: null,
      });
      expect(response.headers.etag).toMatch(/^W\//);
    });

    it('points the winner at the order they have to pay for', async () => {
      const closesAt = new Date(Date.now() - HOUR);
      const won = await createAuctionRow(prisma, {
        status: 'CLOSED',
        startsAt: new Date(closesAt.getTime() - 24 * HOUR),
        closesAt,
        resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      });
      await createPaidBid(prisma, { auctionId: won.id, userId: bidder.userId, amountSantim: 137 });
      await results.settleAuction(won.id);

      const response = await asUser(app, bidder, 'get', `${API}/me/summary`).expect(200);

      const order = await prisma.order.findFirstOrThrow({ where: { auctionId: won.id } });
      expect(response.body.winnerOrder).toEqual({
        id: order.id,
        dueAt: order.dueAt.toISOString(),
      });
    });

    it('says why somebody may not bid', async () => {
      await prisma.selfExclusion.create({
        data: {
          userId: bidder.userId,
          type: 'BREAK',
          startsAt: new Date(Date.now() - MINUTE),
          endsAt: new Date(Date.now() + 7 * 24 * HOUR),
        },
      });

      const response = await asUser(app, bidder, 'get', `${API}/me/summary`).expect(200);
      expect(response.body).toMatchObject({ canBid: false, canBidReason: 'SELF_EXCLUDED' });

      await prisma.selfExclusion.deleteMany({ where: { userId: bidder.userId } });
    });

    it('answers 304 until one of those numbers moves', async () => {
      const first = await asUser(app, bidder, 'get', `${API}/me/summary`).expect(200);

      await request(app.getHttpServer())
        .get(`${API}/me/summary`)
        .set('Cookie', bidder.cookies)
        .set('If-None-Match', first.headers.etag)
        .expect(304);

      await prisma.notification.create({
        data: { userId: bidder.userId, channel: 'IN_APP', template: 'BID_CONFIRMED', data: {} },
      });

      await request(app.getHttpServer())
        .get(`${API}/me/summary`)
        .set('Cookie', bidder.cookies)
        .set('If-None-Match', first.headers.etag)
        .expect(200);
    });

    it('is never cached by a shared cache', async () => {
      const response = await asUser(app, bidder, 'get', `${API}/me/summary`).expect(200);
      expect(response.headers['cache-control']).toContain('private');
    });

    it('needs a session', async () => {
      await request(app.getHttpServer()).get(`${API}/me/summary`).expect(401);
    });
  });

  describe('POST /admin/auctions/:id/counters/rebuild', () => {
    it('lets an admin repair an auction’s counters', async () => {
      await confirm([100, 200]);
      await prisma.auctionAmount.deleteMany({ where: { auctionId: auction.id } });

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${auction.id}/counters/rebuild`,
      ).expect(200);

      expect(response.body).toMatchObject({ totalConfirmedBids: 2, participantCount: 1 });
      expect(await counters.amountCounts(auction.id)).toEqual([
        { amountSantim: 100, count: 1 },
        { amountSantim: 200, count: 1 },
      ]);
    });

    it('keeps everybody else out', async () => {
      await asUser(
        app,
        bidder,
        'post',
        `${API}/admin/auctions/${auction.id}/counters/rebuild`,
      ).expect(403);

      await request(app.getHttpServer())
        .post(`${API}/admin/auctions/${auction.id}/counters/rebuild`)
        .expect(401);
    });
  });
});
