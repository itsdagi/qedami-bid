import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, signUp, type AuthedSession } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { createOpenAuction } from '../factories/auctions';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('placing bids (B6)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let bidder: AuthedSession;
  let auction: Auction;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await prisma.truncateAllTables();
    bidder = await signUp(app, prisma, { phone: '0936001001' });
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.selfExclusion.deleteMany({});
    // ETB 1.00 to ETB 100.00 in one-santim steps, as the worked example has it.
    auction = await createOpenAuction(prisma, {
      minBidSantim: 100,
      maxBidSantim: 10_000,
      bidStepSantim: 1,
      entryFeeSantim: 2_000,
    });
  });

  function place(
    body: Record<string, unknown>,
    options: { session?: AuthedSession; auctionId?: string; idempotencyKey?: string } = {},
  ) {
    const test = asUser(
      app,
      options.session ?? bidder,
      'post',
      `${API}/auctions/${options.auctionId ?? auction.id}/bids`,
      body,
    );
    return options.idempotencyKey ? test.set('Idempotency-Key', options.idempotencyKey) : test;
  }

  describe('the happy path', () => {
    it('creates one pending bid per amount and one checkout for the lot', async () => {
      const response = await place({ amountsSantim: [136, 137] }).expect(201);

      expect(response.body).toMatchObject({
        totalSantim: 4_000,
        bids: [
          { amountSantim: 136, status: 'PENDING_PAYMENT' },
          { amountSantim: 137, status: 'PENDING_PAYMENT' },
        ],
      });
      expect(response.body.checkoutUrl).toContain('/mock-pay/');
      expect(new Date(response.body.expiresAt).getTime()).toBeGreaterThan(Date.now());

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: response.body.paymentId },
        include: { bids: true },
      });
      expect(stored.userId).toBe(bidder.userId);
      expect(stored.purpose).toBe('ENTRY_FEE');
      expect(stored.amountSantim).toBe(4_000);
      expect(stored.bids).toHaveLength(2);

      // The deadline is queued with the payment, so nothing is left holding an amount.
      await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.PAYMENT_EXPIRE, stored.id) },
      });
    });

    it('lets two different bidders hold the same amount', async () => {
      const other = await signUp(app, prisma, { phone: '0936001002' });

      await place({ amountsSantim: [137] }).expect(201);
      await place({ amountsSantim: [137] }, { session: other }).expect(201);

      // 137 is simply not unique yet; that is the whole game.
      expect(await prisma.bid.count({ where: { auctionId: auction.id, amountSantim: 137 } })).toBe(
        2,
      );
    });

    it('returns the first checkout when the same Idempotency-Key is sent twice', async () => {
      const key = '4f1b0f2e-0f1a-4a1e-9a8b-2c3d4e5f6a7b';

      const first = await place({ amountsSantim: [137] }, { idempotencyKey: key }).expect(201);
      const second = await place({ amountsSantim: [137] }, { idempotencyKey: key }).expect(201);

      expect(second.body.paymentId).toBe(first.body.paymentId);
      expect(second.body.checkoutUrl).toBe(first.body.checkoutUrl);
      expect(await prisma.payment.count({ where: { userId: bidder.userId } })).toBe(1);
      expect(await prisma.bid.count({ where: { userId: bidder.userId } })).toBe(1);
    });

    it('keeps one bidder’s Idempotency-Key clear of another’s', async () => {
      const other = await signUp(app, prisma, { phone: '0936001003' });
      const key = 'shared-key-0001';

      const mine = await place({ amountsSantim: [137] }, { idempotencyKey: key }).expect(201);
      // Two clients can generate the same key; neither may see the other's checkout.
      const theirs = await place(
        { amountsSantim: [250] },
        { session: other, idempotencyKey: key },
      ).expect(201);

      expect(theirs.body.paymentId).not.toBe(mine.body.paymentId);
      expect(theirs.body.checkoutUrl).not.toBe(mine.body.checkoutUrl);

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: theirs.body.paymentId },
      });
      expect(stored.userId).toBe(other.userId);
    });

    it('creates exactly one live bid when the same amount is bid twice at once', async () => {
      const [first, second] = await Promise.all([
        place({ amountsSantim: [137] }),
        place({ amountsSantim: [137] }),
      ]);

      const statuses = [first.status, second.status].sort();
      expect(statuses).toEqual([201, 409]);

      const refused = first.status === 409 ? first : second;
      expect(refused.body.error.code).toBe('BID_DUPLICATE_AMOUNT');

      const live = await prisma.bid.findMany({
        where: { auctionId: auction.id, userId: bidder.userId, amountSantim: 137 },
      });
      expect(live).toHaveLength(1);
      expect(live[0].status).toBe('PENDING_PAYMENT');
    });
  });

  describe('check 1: may this account bid', () => {
    it('refuses a bidder on a break', async () => {
      await prisma.selfExclusion.create({
        data: {
          userId: bidder.userId,
          type: 'BREAK',
          startsAt: new Date(Date.now() - MINUTE),
          endsAt: new Date(Date.now() + 7 * 24 * HOUR),
        },
      });

      const response = await place({ amountsSantim: [137] }).expect(403);
      expect(response.body.error.code).toBe('SELF_EXCLUDED');
      expect(response.body.error.details.reason).toBe('SELF_EXCLUDED');
      expect(await prisma.bid.count()).toBe(0);
    });

    it('refuses an account whose terms are out of date', async () => {
      await prisma.user.update({
        where: { id: bidder.userId },
        data: { termsVersion: '2020-01-01' },
      });

      const response = await place({ amountsSantim: [137] }).expect(403);
      expect(response.body.error.code).toBe('TERMS_UPDATE_REQUIRED');

      await prisma.user.update({
        where: { id: bidder.userId },
        data: { termsVersion: process.env.TERMS_VERSION ?? '2026-12-01' },
      });
    });

    it('needs a session at all', async () => {
      await request(app.getHttpServer())
        .post(`${API}/auctions/${auction.id}/bids`)
        .send({ amountsSantim: [137] })
        .expect(401);
    });
  });

  describe('check 2: is the auction taking bids', () => {
    it('refuses a bid 59 seconds before the close', async () => {
      const closing = await createOpenAuction(prisma, {
        closesAt: new Date(Date.now() + 59_000),
        resultsAt: new Date(Date.now() + 30 * MINUTE),
      });

      const response = await place(
        { amountsSantim: [137] },
        { auctionId: closing.id },
      ).expect(409);

      expect(response.body.error.code).toBe('AUCTION_NOT_OPEN');
      expect(response.body.error.details).toMatchObject({ status: 'OPEN', cutoffSeconds: 60 });
      expect(await prisma.bid.count({ where: { auctionId: closing.id } })).toBe(0);
    });

    it('allows a bid 61 seconds before the close', async () => {
      const closing = await createOpenAuction(prisma, {
        closesAt: new Date(Date.now() + 61_000),
        resultsAt: new Date(Date.now() + 30 * MINUTE),
      });

      await place({ amountsSantim: [137] }, { auctionId: closing.id }).expect(201);
    });

    it.each([['SCHEDULED'], ['CLOSED'], ['CANCELLED'], ['RESULTED']] as const)(
      'refuses a bid on a %s auction',
      async (status) => {
        const other = await createOpenAuction(prisma, { status });

        const response = await place({ amountsSantim: [137] }, { auctionId: other.id }).expect(409);
        expect(response.body.error.details.status).toBe(status);
      },
    );

    it('404s an auction that does not exist', async () => {
      await place(
        { amountsSantim: [137] },
        { auctionId: '00000000-0000-7000-8000-000000000000' },
      ).expect(404);
    });
  });

  describe('check 3: is the request well formed', () => {
    it('refuses an empty list', async () => {
      await place({ amountsSantim: [] }).expect(400);
    });

    it('refuses more than twenty amounts', async () => {
      const amounts = Array.from({ length: 21 }, (_, index) => 1_000 + index);

      const response = await place({ amountsSantim: amounts }).expect(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('accepts exactly twenty', async () => {
      const amounts = Array.from({ length: 20 }, (_, index) => 1_000 + index);

      const response = await place({ amountsSantim: amounts }).expect(201);
      expect(response.body.totalSantim).toBe(20 * 2_000);
    });

    it('refuses a fractional amount: money is always integer santim', async () => {
      await place({ amountsSantim: [137.5] }).expect(400);
    });

    it('refuses the same amount twice in one request', async () => {
      const response = await place({ amountsSantim: [137, 250, 137] }).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
      expect(response.body.error.details.amounts).toEqual([137]);
      expect(await prisma.bid.count()).toBe(0);
    });

    it('refuses an unknown field', async () => {
      await place({ amountsSantim: [137], sneaky: true }).expect(400);
    });
  });

  describe('check 4: is every amount allowed', () => {
    it('refuses an amount below the minimum, naming it', async () => {
      const response = await place({ amountsSantim: [99, 137] }).expect(400);

      expect(response.body.error.code).toBe('BID_OUT_OF_RANGE');
      expect(response.body.error.details).toMatchObject({
        amounts: [99],
        minBidSantim: 100,
        maxBidSantim: 10_000,
      });
    });

    it('refuses an amount that is not on the step', async () => {
      const stepped = await createOpenAuction(prisma, {
        minBidSantim: 100,
        maxBidSantim: 10_000,
        bidStepSantim: 5,
      });

      const response = await place(
        { amountsSantim: [137] },
        { auctionId: stepped.id },
      ).expect(400);

      expect(response.body.error.code).toBe('BID_INVALID_STEP');
      expect(response.body.error.details).toMatchObject({ amounts: [137], bidStepSantim: 5 });
    });

    it('accepts 136 and 137 with a one-santim step', async () => {
      await place({ amountsSantim: [136, 137] }).expect(201);
    });
  });

  describe('check 5: is the bidder already holding the amount', () => {
    it('refuses an amount this bidder already has pending', async () => {
      await place({ amountsSantim: [137] }).expect(201);

      const response = await place({ amountsSantim: [137, 250] }).expect(409);
      expect(response.body.error.code).toBe('BID_DUPLICATE_AMOUNT');
      expect(response.body.error.details.amounts).toEqual([137]);
      // Nothing was written: 250 was fine, but the request as a whole was not.
      expect(await prisma.bid.count({ where: { amountSantim: 250 } })).toBe(0);
    });

    it('lets the bidder take the amount again once the earlier bid expired', async () => {
      const first = await place({ amountsSantim: [137] }).expect(201);
      await prisma.payment.update({
        where: { id: first.body.paymentId },
        data: { status: 'EXPIRED' },
      });
      await prisma.bid.updateMany({
        where: { paymentId: first.body.paymentId },
        data: { status: 'EXPIRED' },
      });

      await place({ amountsSantim: [137] }).expect(201);
    });

    it('counts a confirmed bid as held', async () => {
      const first = await place({ amountsSantim: [137] }).expect(201);
      await prisma.bid.updateMany({
        where: { paymentId: first.body.paymentId },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
      });

      await place({ amountsSantim: [137] }).expect(409);
    });
  });

  describe('check 6: the auction’s own per-person limit', () => {
    it('refuses a request that would take the bidder past it', async () => {
      const limited = await createOpenAuction(prisma, {
        minBidSantim: 100,
        maxBidSantim: 10_000,
        maxBidsPerUser: 2,
      });

      await place({ amountsSantim: [137] }, { auctionId: limited.id }).expect(201);

      const response = await place(
        { amountsSantim: [250, 300] },
        { auctionId: limited.id },
      ).expect(409);
      expect(response.body.error.code).toBe('BID_LIMIT_REACHED');
      expect(response.body.error.details).toMatchObject({
        maxBidsPerUser: 2,
        liveBids: 1,
        requested: 2,
      });

      // One more is still fine: the limit is two, not one.
      await place({ amountsSantim: [250] }, { auctionId: limited.id }).expect(201);
    });

    it('ignores expired bids when counting towards the limit', async () => {
      const limited = await createOpenAuction(prisma, {
        minBidSantim: 100,
        maxBidSantim: 10_000,
        maxBidsPerUser: 1,
      });

      const first = await place({ amountsSantim: [137] }, { auctionId: limited.id }).expect(201);
      await prisma.bid.updateMany({
        where: { paymentId: first.body.paymentId },
        data: { status: 'EXPIRED' },
      });

      await place({ amountsSantim: [250] }, { auctionId: limited.id }).expect(201);
    });
  });

  describe('check 8: how many checkouts are already open', () => {
    it('refuses a fourth unpaid checkout in the same auction', async () => {
      for (const amount of [137, 250, 300]) {
        await place({ amountsSantim: [amount] }).expect(201);
      }

      const response = await place({ amountsSantim: [400] }).expect(409);
      expect(response.body.error.code).toBe('TOO_MANY_PENDING_PAYMENTS');
      expect(response.body.error.details).toMatchObject({ pending: 3, limit: 3 });
    });

    it('counts only this auction’s checkouts', async () => {
      for (const amount of [137, 250, 300]) {
        await place({ amountsSantim: [amount] }).expect(201);
      }

      const elsewhere = await createOpenAuction(prisma, {
        minBidSantim: 100,
        maxBidSantim: 10_000,
      });
      await place({ amountsSantim: [137] }, { auctionId: elsewhere.id }).expect(201);
    });

    it('frees a slot when a checkout is settled', async () => {
      const first = await place({ amountsSantim: [137] }).expect(201);
      for (const amount of [250, 300]) {
        await place({ amountsSantim: [amount] }).expect(201);
      }
      await prisma.payment.update({
        where: { id: first.body.paymentId },
        data: { status: 'EXPIRED' },
      });
      await prisma.bid.updateMany({
        where: { paymentId: first.body.paymentId },
        data: { status: 'EXPIRED' },
      });

      await place({ amountsSantim: [400] }).expect(201);
    });
  });
});
