import { createHash } from 'node:crypto';
import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, signUp, signUpAdmin, type AuthedSession } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { ALGORITHM_VERSION, ResultsService, publicDisplayName } from '../../src/modules/results';
import { createAuctionRow, createPaidBid } from '../factories/auctions';
import { createBidder } from '../factories/payments';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('published results (B7)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let results: ResultsService;
  let admin: AuthedSession;
  let support: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    results = app.get(ResultsService);
    await prisma.truncateAllTables();
    admin = await signUpAdmin(app, prisma, '0938001001');
    support = await signUp(app, prisma, { phone: '0938001002' });
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.order.deleteMany({});
    await prisma.auctionResult.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.auction.deleteMany({});
    await prisma.job.deleteMany({});
  });

  async function closedAuction(overrides: Record<string, unknown> = {}): Promise<Auction> {
    const closesAt = new Date(Date.now() - HOUR);
    return createAuctionRow(prisma, {
      status: 'CLOSED',
      startsAt: new Date(closesAt.getTime() - 24 * HOUR),
      closesAt,
      resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      ...overrides,
    });
  }

  async function bidder(auction: Auction, amounts: number[], fullName = 'Test Bidder') {
    const user = await createBidder(prisma, { fullName });
    for (const amountSantim of amounts) {
      await createPaidBid(prisma, { auctionId: auction.id, userId: user.id, amountSantim });
    }
    return user;
  }

  /** The worked example, resulted and published. */
  async function resultedAuction(): Promise<{ auction: Auction; winnerId: string }> {
    const auction = await closedAuction();
    await bidder(auction, [100], 'Abebe Bikila');
    await bidder(auction, [100, 305], 'Sara Tesfaye');
    const kebede = await bidder(auction, [137], 'Kebede Alemu');
    await bidder(auction, [210], 'Hana Girma');
    await bidder(auction, [210], 'Dawit Mekonnen');

    await results.settleAuction(auction.id);
    return { auction, winnerId: kebede.id };
  }

  describe('GET /auctions/:id/results', () => {
    it('publishes the winner, the totals and the distribution', async () => {
      const { auction } = await resultedAuction();

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results`)
        .expect(200)
        .expect('Cache-Control', 'public, max-age=60');

      expect(response.body).toMatchObject({
        status: 'RESULTED',
        winningAmountSantim: 137,
        winner: { displayName: 'Kebede A.', phoneMasked: expect.stringContaining('****') },
        totalConfirmedBids: 6,
        totalParticipants: 5,
        uniqueAmountCount: 2,
        algorithmVersion: ALGORITHM_VERSION,
      });
      expect(response.body.bidSetHash).toMatch(/^[0-9a-f]{64}$/);

      // Amounts and counts, lowest first, and never a name against one.
      expect(response.body.distribution).toEqual([
        { amountSantim: 100, count: 2 },
        { amountSantim: 137, count: 1 },
        { amountSantim: 210, count: 2 },
        { amountSantim: 305, count: 1 },
      ]);
      expect(JSON.stringify(response.body.distribution)).not.toContain('userId');
    });

    it('names nobody beyond a first name and an initial', async () => {
      const { auction, winnerId } = await resultedAuction();
      const winner = await prisma.user.findUniqueOrThrow({ where: { id: winnerId } });

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results`)
        .expect(200);

      expect(response.body.winner.displayName).toBe('Kebede A.');
      // Neither the full name nor the real number ever leaves the server.
      expect(JSON.stringify(response.body)).not.toContain(winner.fullName);
      expect(JSON.stringify(response.body)).not.toContain(winner.phone);
      expect(JSON.stringify(response.body)).not.toContain(winnerId);
    });

    it('says so plainly when there was no winner', async () => {
      const auction = await closedAuction();
      await bidder(auction, [100]);
      await bidder(auction, [100]);
      await results.settleAuction(auction.id);

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results`)
        .expect(200);

      expect(response.body).toMatchObject({
        status: 'NO_WINNER',
        winningAmountSantim: null,
        winner: null,
        uniqueAmountCount: 0,
      });
    });

    it('pages the distribution', async () => {
      const auction = await closedAuction({ minBidSantim: 1, maxBidSantim: 10_000 });
      const user = await createBidder(prisma);
      for (const amountSantim of [100, 200, 300, 400, 500]) {
        await createPaidBid(prisma, { auctionId: auction.id, userId: user.id, amountSantim });
      }
      await results.settleAuction(auction.id);

      const first = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results?limit=2`)
        .expect(200);
      expect(first.body.distribution.map((row: { amountSantim: number }) => row.amountSantim)).toEqual(
        [100, 200],
      );
      expect(first.body.distributionMeta).toEqual({ nextCursor: '200', count: 2 });

      const second = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results?limit=2&cursor=200`)
        .expect(200);
      expect(second.body.distribution.map((row: { amountSantim: number }) => row.amountSantim)).toEqual(
        [300, 400],
      );

      const last = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results?limit=2&cursor=400`)
        .expect(200);
      expect(last.body.distributionMeta.nextCursor).toBeNull();
      // The rest of the payload is the same on every page.
      expect(last.body.bidSetHash).toBe(first.body.bidSetHash);
    });

    it('refuses a result that is not out yet', async () => {
      const auction = await closedAuction();

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results`)
        .expect(403);
      expect(response.body.error.code).toBe('BIDS_HIDDEN_UNTIL_CLOSE');
    });

    it('refuses an open auction’s result', async () => {
      const open = await createAuctionRow(prisma, { status: 'OPEN' });

      await request(app.getHttpServer()).get(`${API}/auctions/${open.id}/results`).expect(403);
    });

    it('404s an auction that does not exist', async () => {
      await request(app.getHttpServer())
        .get(`${API}/auctions/00000000-0000-7000-8000-000000000000/results`)
        .expect(404);
    });

    it('refuses a cursor that is not an amount', async () => {
      const { auction } = await resultedAuction();

      await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results?cursor=cheese`)
        .expect(400);
    });
  });

  describe('GET /auctions/:id/results/bids.csv', () => {
    it('lets anybody recompute the published hash', async () => {
      const { auction } = await resultedAuction();

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results/bids.csv`)
        .expect(200)
        .expect('Content-Type', /text\/csv/);

      const lines = response.text.split('\n');
      expect(lines[0]).toBe('bidId,amountSantim');
      expect(lines).toHaveLength(7);

      // This is the whole point of publishing it: the hash is checkable by hand.
      const recomputed = createHash('sha256')
        .update(lines.slice(1).map((row) => row.replace(',', ':')).join('\n'), 'utf8')
        .digest('hex');

      const published = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(recomputed).toBe(published.bidSetHash);
    });

    it('carries amounts and bid ids only, never a bidder', async () => {
      const { auction, winnerId } = await resultedAuction();

      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results/bids.csv`)
        .expect(200);

      expect(response.text).not.toContain(winnerId);
      expect(response.text).not.toContain('Kebede');
    });

    it('is not served before the result is out', async () => {
      const auction = await closedAuction();

      await request(app.getHttpServer())
        .get(`${API}/auctions/${auction.id}/results/bids.csv`)
        .expect(403);
    });
  });

  describe('bid outcomes on my-bids', () => {
    it('tells each bidder what became of each of their bids', async () => {
      const auction = await closedAuction();
      const winner = await signUp(app, prisma, { phone: '0938002001' });
      const loser = await signUp(app, prisma, { phone: '0938002002' });

      // The winner also holds a higher unique amount and a duplicated one.
      await createPaidBid(prisma, { auctionId: auction.id, userId: winner.userId, amountSantim: 137 });
      await createPaidBid(prisma, { auctionId: auction.id, userId: winner.userId, amountSantim: 400 });
      await createPaidBid(prisma, { auctionId: auction.id, userId: winner.userId, amountSantim: 500 });
      await createPaidBid(prisma, { auctionId: auction.id, userId: loser.userId, amountSantim: 500 });
      const late = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: loser.userId,
        amountSantim: 100,
      });
      await prisma.bid.update({ where: { id: late.bid.id }, data: { status: 'LATE' } });
      const expired = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: loser.userId,
        amountSantim: 110,
      });
      await prisma.bid.update({ where: { id: expired.bid.id }, data: { status: 'EXPIRED' } });

      await results.settleAuction(auction.id);

      const mine = await asUser(app, winner, 'get', `${API}/auctions/${auction.id}/my-bids`).expect(
        200,
      );
      expect(
        mine.body.data.map((bid: { amountSantim: number; outcome: string }) => [
          bid.amountSantim,
          bid.outcome,
        ]),
      ).toEqual([
        [137, 'WON'],
        [400, 'UNIQUE_NOT_LOWEST'],
        [500, 'NOT_UNIQUE'],
      ]);

      const theirs = await asUser(app, loser, 'get', `${API}/auctions/${auction.id}/my-bids`).expect(
        200,
      );
      expect(
        theirs.body.data.map((bid: { amountSantim: number; outcome: string }) => [
          bid.amountSantim,
          bid.outcome,
        ]),
      ).toEqual([
        [100, 'LATE'],
        [110, 'EXPIRED'],
        [500, 'NOT_UNIQUE'],
      ]);
    });

    it('says nothing about outcomes before the result is out', async () => {
      const auction = await closedAuction();
      const bidderSession = await signUp(app, prisma, { phone: '0938002003' });
      await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: bidderSession.userId,
        amountSantim: 137,
      });

      const mine = await asUser(
        app,
        bidderSession,
        'get',
        `${API}/auctions/${auction.id}/my-bids`,
      ).expect(200);
      expect(mine.body.data[0].outcome).toBeNull();
    });

    it('carries the outcome through /me/bids as well', async () => {
      const auction = await closedAuction();
      const bidderSession = await signUp(app, prisma, { phone: '0938002004' });
      await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: bidderSession.userId,
        amountSantim: 137,
      });
      await results.settleAuction(auction.id);

      const response = await asUser(app, bidderSession, 'get', `${API}/me/bids?tab=past`).expect(
        200,
      );
      expect(response.body.data[0].bids[0]).toMatchObject({ amountSantim: 137, outcome: 'WON' });
    });
  });

  describe('admin tools', () => {
    it('dry-runs a closed auction without publishing anything', async () => {
      const auction = await closedAuction();
      await bidder(auction, [100], 'Abebe Bikila');
      await bidder(auction, [100], 'Sara Tesfaye');
      await bidder(auction, [137], 'Kebede Alemu');

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${auction.id}/results/dry-run`,
      ).expect(200);

      expect(response.body).toMatchObject({
        auctionId: auction.id,
        uniqueAmountCount: 1,
        totalConfirmedBids: 3,
        totalParticipants: 3,
        crossCheckAgrees: true,
        algorithmVersion: ALGORITHM_VERSION,
      });
      expect(response.body.winner.amountSantim).toBe(137);

      // Nothing was saved and the auction has not moved.
      expect(await prisma.auctionResult.count({ where: { auctionId: auction.id } })).toBe(0);
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'CLOSED',
      );
    });

    it('refuses a dry-run on an open auction', async () => {
      const open = await createAuctionRow(prisma, { status: 'OPEN' });

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${open.id}/results/dry-run`,
      ).expect(409);
      expect(response.body.error.code).toBe('AUCTION_NOT_OPEN');
    });

    it('refuses a dry-run once the result is published', async () => {
      const { auction } = await resultedAuction();

      await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${auction.id}/results/dry-run`,
      ).expect(409);
    });

    it('forces a result and records who did it', async () => {
      const auction = await closedAuction();
      await bidder(auction, [137]);

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${auction.id}/results/force`,
      ).expect(200);

      expect(response.body.outcome).toBe('RESULTED');
      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: 'AUCTION_RESULTED' },
      });
      expect(entry.actorId).toBe(admin.userId);
    });

    it('keeps staff who are not admins out', async () => {
      const auction = await closedAuction();
      await prisma.user.update({ where: { id: support.userId }, data: { role: 'SUPPORT' } });
      const staff = await signUp(app, prisma, { phone: '0938001003' });
      await prisma.user.update({ where: { id: staff.userId }, data: { role: 'SUPPORT' } });

      await asUser(
        app,
        staff,
        'post',
        `${API}/admin/auctions/${auction.id}/results/dry-run`,
      ).expect(403);
    });

    it('keeps everybody else out', async () => {
      const auction = await closedAuction();

      await request(app.getHttpServer())
        .post(`${API}/admin/auctions/${auction.id}/results/dry-run`)
        .expect(401);
    });
  });

  describe('publicDisplayName', () => {
    it.each([
      ['Kebede Alemu', 'Kebede A.'],
      ['Kebede Alemu Bekele', 'Kebede A.'],
      ['Kebede', 'Kebede'],
      ['  Kebede   Alemu  ', 'Kebede A.'],
      ['', 'A bidder'],
    ])('turns %p into %p', (fullName, expected) => {
      expect(publicDisplayName(fullName)).toBe(expected);
    });
  });
});
