import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, signUp, type AuthedSession } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { AuditAction } from '../../src/modules/audit';
import { JobRunner } from '../../src/modules/jobs';
import { APPLY_PENDING_KEY, LimitsService } from '../../src/modules/limits';
import { createOpenAuction } from '../factories/auctions';
import { createPendingPayment } from '../factories/payments';

const ETB = 100;
const HOUR = 60 * 60 * 1000;

describe('spending limits (B10)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let limits: LimitsService;
  let runner: JobRunner;
  let user: AuthedSession;
  let auction: Auction;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    limits = app.get(LimitsService);
    runner = app.get(JobRunner);
    await prisma.truncateAllTables();
    user = await signUp(app, prisma, { phone: '0945001001' });
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    await prisma.systemState.deleteMany({});
    await prisma.spendingLimit.deleteMany({});
    await prisma.selfExclusion.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.auction.deleteMany({});
    // ETB 100 an amount, the fee the worked example uses.
    auction = await createOpenAuction(prisma, {
      minBidSantim: 1,
      maxBidSantim: 10_000,
      entryFeeSantim: 100 * ETB,
    });
  });

  /** Entry fees already spent in this period, as a paid checkout would record them. */
  async function alreadySpent(amountSantim: number, status: 'PAID' | 'PENDING' | 'REFUNDED' = 'PAID') {
    return createPendingPayment(prisma, {
      userId: user.userId,
      auctionId: auction.id,
      amountsSantim: [Math.floor(Math.random() * 9_000) + 1_000],
      amountSantim,
      status,
    });
  }

  function setLimits(body: Record<string, unknown>) {
    return asUser(app, user, 'put', `${API}/me/limits`, body);
  }

  describe('GET /me/limits', () => {
    it('reports no limit for every period until one is set', async () => {
      const response = await asUser(app, user, 'get', `${API}/me/limits`)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');

      expect(response.body.limits.map((row: { period: string }) => row.period)).toEqual([
        'WEEKLY',
        'MONTHLY',
      ]);
      for (const row of response.body.limits) {
        expect(row).toMatchObject({
          amountSantim: null,
          spentSantim: 0,
          remainingSantim: null,
          pendingSantim: null,
          pendingRemoval: false,
        });
      }
    });

    it('counts what has been spent, and what is left', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);
      await alreadySpent(100 * ETB);

      const response = await asUser(app, user, 'get', `${API}/me/limits`).expect(200);

      const weekly = response.body.limits.find((row: { period: string }) => row.period === 'WEEKLY');
      expect(weekly).toMatchObject({
        amountSantim: 30_000,
        spentSantim: 10_000,
        remainingSantim: 20_000,
      });
    });

    it('counts an open checkout as spent: it is money already committed', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);
      await alreadySpent(100 * ETB, 'PENDING');

      expect(await limits.spent(user.userId, 'WEEKLY')).toBe(10_000);
    });

    it('does not count a refunded payment', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);
      await alreadySpent(100 * ETB, 'REFUNDED');

      expect(await limits.spent(user.userId, 'WEEKLY')).toBe(0);
    });

    it('does not count what was spent in an earlier period', async () => {
      const old = await alreadySpent(100 * ETB);
      await prisma.$executeRaw`
        UPDATE "Payment" SET "createdAt" = ${new Date(Date.now() - 40 * 24 * HOUR)}
        WHERE "id" = ${old.id}::uuid
      `;

      expect(await limits.spent(user.userId, 'MONTHLY')).toBe(0);
    });

    it('needs a session', async () => {
      await request(app.getHttpServer()).get(`${API}/me/limits`).expect(401);
    });
  });

  describe('PUT /me/limits', () => {
    it('applies a new limit at once', async () => {
      const response = await setLimits({ weekly: 300 * ETB }).expect(200);

      const weekly = response.body.limits.find((row: { period: string }) => row.period === 'WEEKLY');
      expect(weekly).toMatchObject({ amountSantim: 30_000, pendingEffectiveAt: null });
      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: user.userId, action: AuditAction.LIMIT_CHANGED },
      });
    });

    it('applies a lower limit at once', async () => {
      await setLimits({ weekly: 1_000 * ETB }).expect(200);

      const response = await setLimits({ weekly: 200 * ETB }).expect(200);

      const weekly = response.body.limits.find((row: { period: string }) => row.period === 'WEEKLY');
      expect(weekly).toMatchObject({ amountSantim: 20_000, pendingSantim: null });
    });

    it('makes a higher limit wait a day', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);

      const response = await setLimits({ weekly: 1_000 * ETB }).expect(200);

      const weekly = response.body.limits.find((row: { period: string }) => row.period === 'WEEKLY');
      // The old cap is still the one in force.
      expect(weekly.amountSantim).toBe(30_000);
      expect(weekly.pendingSantim).toBe(100_000);
      expect(Date.parse(weekly.pendingEffectiveAt)).toBeGreaterThan(Date.now() + 23 * HOUR);
    });

    it('makes removing a limit wait a day too', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);

      const response = await setLimits({ weekly: null }).expect(200);

      const weekly = response.body.limits.find((row: { period: string }) => row.period === 'WEEKLY');
      expect(weekly.amountSantim).toBe(30_000);
      expect(weekly.pendingRemoval).toBe(true);
      expect(weekly.pendingEffectiveAt).not.toBeNull();
    });

    it('cancels a waiting increase when the user tightens again', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);
      await setLimits({ weekly: 1_000 * ETB }).expect(200);

      const response = await setLimits({ weekly: 200 * ETB }).expect(200);

      const weekly = response.body.limits.find((row: { period: string }) => row.period === 'WEEKLY');
      expect(weekly).toMatchObject({
        amountSantim: 20_000,
        pendingSantim: null,
        pendingEffectiveAt: null,
      });
    });

    it('sets both periods at once', async () => {
      const response = await setLimits({
        weekly: 300 * ETB,
        monthly: 3_000 * ETB,
      }).expect(200);

      expect(
        response.body.limits.map((row: { amountSantim: number }) => row.amountSantim),
      ).toEqual([30_000, 300_000]);
    });

    it('leaves a period the request does not name alone', async () => {
      await setLimits({ weekly: 300 * ETB, monthly: 3_000 * ETB }).expect(200);

      const response = await setLimits({ weekly: 200 * ETB }).expect(200);

      const monthly = response.body.limits.find(
        (row: { period: string }) => row.period === 'MONTHLY',
      );
      expect(monthly.amountSantim).toBe(300_000);
    });

    it('refuses a request that names nothing', async () => {
      await setLimits({}).expect(400);
    });

    it('refuses a limit too small to mean anything', async () => {
      await setLimits({ weekly: 0 }).expect(400);
      await setLimits({ weekly: -100 }).expect(400);
      await setLimits({ weekly: 50.5 }).expect(400);
    });

    it('refuses an unknown period', async () => {
      await setLimits({ yearly: 300 * ETB }).expect(400);
    });
  });

  describe('the waiting increase lands', () => {
    it('is applied by the recurring task, not before', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);
      await setLimits({ weekly: 1_000 * ETB }).expect(200);

      // Nothing to do yet: the day has not passed.
      expect(await limits.applyPending()).toBe(0);
      expect(
        (
          await prisma.spendingLimit.findFirstOrThrow({
            where: { userId: user.userId, period: 'WEEKLY' },
          })
        ).amountSantim,
      ).toBe(30_000);

      await prisma.spendingLimit.updateMany({
        where: { userId: user.userId, period: 'WEEKLY' },
        data: { pendingEffectiveAt: new Date(Date.now() - 1_000) },
      });

      expect(await limits.applyPending()).toBe(1);
      const stored = await prisma.spendingLimit.findFirstOrThrow({
        where: { userId: user.userId, period: 'WEEKLY' },
      });
      expect(stored).toMatchObject({
        amountSantim: 100_000,
        pendingSantim: null,
        pendingEffectiveAt: null,
      });
    });

    it('removes the limit when that is what was asked for', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);
      await setLimits({ weekly: null }).expect(200);
      await prisma.spendingLimit.updateMany({
        where: { userId: user.userId, period: 'WEEKLY' },
        data: { pendingEffectiveAt: new Date(Date.now() - 1_000) },
      });

      expect(await limits.applyPending()).toBe(1);
      expect(
        await prisma.spendingLimit.count({ where: { userId: user.userId, period: 'WEEKLY' } }),
      ).toBe(0);
    });

    it('runs from the cron pass', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);
      await setLimits({ weekly: 1_000 * ETB }).expect(200);
      await prisma.spendingLimit.updateMany({
        where: { userId: user.userId },
        data: { pendingEffectiveAt: new Date(Date.now() - 1_000) },
      });

      const summary = await runner.runOnce();
      expect(summary.recurringRan).toContain(APPLY_PENDING_KEY);

      expect(
        (
          await prisma.spendingLimit.findFirstOrThrow({
            where: { userId: user.userId, period: 'WEEKLY' },
          })
        ).amountSantim,
      ).toBe(100_000);
    });

    it('runs at most once every ten minutes', async () => {
      expect((await runner.runOnce()).recurringRan).toContain(APPLY_PENDING_KEY);
      expect((await runner.runOnce()).recurringRan).not.toContain(APPLY_PENDING_KEY);
    });
  });

  describe('check', () => {
    it('refuses a bid that would take the user past the weekly cap', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);

      // Four amounts at ETB 100 each is ETB 400: a hundred too far.
      const response = await asUser(app, user, 'post', `${API}/auctions/${auction.id}/bids`, {
        amountsSantim: [100, 200, 300, 400],
      }).expect(409);

      expect(response.body.error.code).toBe('SPENDING_LIMIT_EXCEEDED');
      expect(response.body.error.details).toMatchObject({
        period: 'WEEKLY',
        remainingSantim: 30_000,
        limitSantim: 30_000,
        spentSantim: 0,
      });
      expect(await prisma.bid.count()).toBe(0);
    });

    it('allows a bid that fits exactly', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);

      await asUser(app, user, 'post', `${API}/auctions/${auction.id}/bids`, {
        amountsSantim: [100, 200, 300],
      }).expect(201);
    });

    it('counts what is already spent', async () => {
      await setLimits({ weekly: 300 * ETB }).expect(200);
      await alreadySpent(200 * ETB);

      const response = await asUser(app, user, 'post', `${API}/auctions/${auction.id}/bids`, {
        amountsSantim: [100, 200],
      }).expect(409);
      expect(response.body.error.details.remainingSantim).toBe(10_000);

      // One more amount still fits.
      await asUser(app, user, 'post', `${API}/auctions/${auction.id}/bids`, {
        amountsSantim: [100],
      }).expect(201);
    });

    it('reports the period with the least room left', async () => {
      await setLimits({ weekly: 200 * ETB, monthly: 1_000 * ETB }).expect(200);

      const breach = await limits.check(user.userId, 500 * ETB);
      expect(breach).toMatchObject({ period: 'WEEKLY', remainingSantim: 20_000 });
    });

    it('says nothing when no limit is set', async () => {
      expect(await limits.check(user.userId, 10_000 * ETB)).toBeNull();
    });

    it('does not apply to a winner payment', async () => {
      await setLimits({ weekly: 100 }).expect(200);

      // The prize is what they already won, not a new bet: B9 never asks.
      expect(await limits.check(user.userId, 0)).toBeNull();
    });
  });
});
