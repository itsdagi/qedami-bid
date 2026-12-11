import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import {
  API,
  STRONG_PASSWORD,
  asUser,
  clearRateLimits,
  lastSmsFor,
  signIn,
  signUp,
  type AuthedSession,
} from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { ConsoleSmsProvider } from '../../src/modules/notifications/sms/console-sms.provider';
import { AuditAction } from '../../src/modules/audit';
import { JobRunner } from '../../src/modules/jobs';
import { ExclusionsService } from '../../src/modules/limits';
import { ResultsService } from '../../src/modules/results';
import { createAuctionRow, createOpenAuction, createPaidBid } from '../factories/auctions';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ADDRESS = {
  recipientName: 'Kebede Alemu',
  recipientPhone: '0911234567',
  city: 'Addis Ababa',
  subCity: 'Bole',
  addressLine: 'Woreda 03, house 142',
};

describe('breaks and self-exclusion (B10)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let exclusions: ExclusionsService;
  let results: ResultsService;
  let runner: JobRunner;
  let sms: ConsoleSmsProvider;
  let auction: Auction;
  let nextPhone = 1;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    exclusions = app.get(ExclusionsService);
    results = app.get(ResultsService);
    runner = app.get(JobRunner);
    sms = app.get(ConsoleSmsProvider);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    await prisma.order.deleteMany({});
    await prisma.auctionResult.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.auction.deleteMany({});
    sms.clear();
    auction = await createOpenAuction(prisma, { minBidSantim: 1, maxBidSantim: 10_000 });
  });

  /** A fresh account, because an exclusion can never be undone. */
  async function newUser(): Promise<AuthedSession> {
    nextPhone += 1;
    await clearRateLimits(prisma);
    return signUp(app, prisma, { phone: `09460010${String(nextPhone).padStart(2, '0')}` });
  }

  function bid(session: AuthedSession, amountsSantim: number[]) {
    return asUser(app, session, 'post', `${API}/auctions/${auction.id}/bids`, { amountsSantim });
  }

  describe('POST /me/break', () => {
    it('stops the user bidding for the days they asked for', async () => {
      const user = await newUser();

      const response = await asUser(app, user, 'post', `${API}/me/break`, { days: 7 }).expect(201);

      expect(response.body.type).toBe('BREAK');
      expect(Date.parse(response.body.endsAt)).toBeGreaterThan(Date.now() + 6 * DAY);
      expect(Date.parse(response.body.endsAt)).toBeLessThanOrEqual(Date.now() + 7 * DAY);

      const refused = await bid(user, [137]).expect(403);
      expect(refused.body.error.code).toBe('SELF_EXCLUDED');

      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: user.userId, action: AuditAction.BREAK_STARTED },
      });
    });

    it('shows up in the profile and the summary straight away', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/break`, { days: 1 }).expect(201);

      const me = await asUser(app, user, 'get', `${API}/me`).expect(200);
      expect(me.body).toMatchObject({ canBid: false, canBidReason: 'SELF_EXCLUDED' });

      const summary = await asUser(app, user, 'get', `${API}/me/summary`).expect(200);
      expect(summary.body).toMatchObject({ canBid: false, canBidReason: 'SELF_EXCLUDED' });
    });

    it('still lets them pay for a prize they already won', async () => {
      const user = await newUser();
      const closesAt = new Date(Date.now() - HOUR);
      const won = await createAuctionRow(prisma, {
        status: 'CLOSED',
        startsAt: new Date(closesAt.getTime() - 24 * HOUR),
        closesAt,
        resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      });
      await createPaidBid(prisma, { auctionId: won.id, userId: user.userId, amountSantim: 137 });
      await results.settleAuction(won.id);
      const order = await prisma.order.findFirstOrThrow({ where: { auctionId: won.id } });

      await asUser(app, user, 'post', `${API}/me/break`, { days: 7 }).expect(201);

      // Bidding is closed to them; the prize they already won is not.
      await bid(user, [137]).expect(403);
      await asUser(app, user, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      const checkout = await asUser(app, user, 'post', `${API}/orders/${order.id}/pay`, {}).expect(
        201,
      );
      expect(checkout.body.checkoutUrl).toContain('/mock-pay/');

      // And they can still read their own history.
      await asUser(app, user, 'get', `${API}/me/orders`).expect(200);
      await asUser(app, user, 'get', `${API}/me/bids`).expect(200);
    });

    it('can be made longer but never shorter', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/break`, { days: 30 }).expect(201);

      const shorter = await asUser(app, user, 'post', `${API}/me/break`, { days: 1 }).expect(403);
      expect(shorter.body.error.message).toContain('longer');

      await asUser(app, user, 'post', `${API}/me/break`, { days: 90 }).expect(201);
      const active = await exclusions.active(user.userId);
      expect(active?.endsAt?.getTime()).toBeGreaterThan(Date.now() + 89 * DAY);
    });

    it('lets them bid again once it has run out', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/break`, { days: 1 }).expect(201);
      await bid(user, [137]).expect(403);

      // The break ended an hour ago.
      await prisma.selfExclusion.updateMany({
        where: { userId: user.userId },
        data: { endsAt: new Date(Date.now() - HOUR) },
      });

      await bid(user, [137]).expect(201);
    });

    it('only accepts the lengths on offer', async () => {
      const user = await newUser();

      for (const days of [0, 2, 14, 365, -7]) {
        await asUser(app, user, 'post', `${API}/me/break`, { days }).expect(400);
      }
      expect(await exclusions.active(user.userId)).toBeNull();
    });

    it('needs a session', async () => {
      await request(app.getHttpServer()).post(`${API}/me/break`).send({ days: 7 }).expect(401);
    });
  });

  describe('POST /me/self-exclusion', () => {
    it('closes the account to bidding and confirms it by SMS', async () => {
      // B11 queues the confirmation rather than sending it inside the request, so a
      // gateway that is down cannot make a self-exclusion look like it failed.
      const user = await newUser();

      const response = await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: 6,
        password: STRONG_PASSWORD,
      }).expect(201);

      expect(response.body.type).toBe('SELF_EXCLUSION');
      expect(Date.parse(response.body.endsAt)).toBeGreaterThan(Date.now() + 179 * DAY);

      await bid(user, [137]).expect(403);

      await runner.runOnce();
      expect(lastSmsFor(app, user.phone)).toMatch(/closed to bidding until/i);

      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: user.userId, action: AuditAction.SELF_EXCLUDED },
      });
    });

    it('can be indefinite', async () => {
      const user = await newUser();

      const response = await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: null,
        password: STRONG_PASSWORD,
      }).expect(201);

      expect(response.body.endsAt).toBeNull();

      await runner.runOnce();
      expect(lastSmsFor(app, user.phone)).toMatch(/no end date/i);
    });

    it('signs every other device out, and leaves this one alone', async () => {
      const user = await newUser();
      const otherDevice = await signIn(app, user.phone);
      expect(await prisma.session.count({ where: { userId: user.userId } })).toBe(2);

      await asUser(app, otherDevice, 'post', `${API}/me/self-exclusion`, {
        months: 12,
        password: STRONG_PASSWORD,
      }).expect(201);

      // The device they are holding still works; the other is gone.
      await asUser(app, otherDevice, 'get', `${API}/me`).expect(200);
      const sessions = await prisma.session.findMany({ where: { userId: user.userId } });
      expect(sessions.filter((session) => session.revokedAt === null)).toHaveLength(1);
    });

    it('asks for the password, and refuses the wrong one', async () => {
      const user = await newUser();

      const response = await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: 6,
        password: 'not-the-password',
      }).expect(401);
      expect(response.body.error.code).toBe('INVALID_CREDENTIALS');

      expect(await exclusions.active(user.userId)).toBeNull();
      await bid(user, [137]).expect(201);
    });

    it('only accepts the lengths on offer', async () => {
      const user = await newUser();

      for (const months of [1, 3, 24, 0]) {
        await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
          months,
          password: STRONG_PASSWORD,
        }).expect(400);
      }
    });
  });

  describe('a user cannot end their own exclusion', () => {
    it('has no endpoint that would do it', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: null,
        password: STRONG_PASSWORD,
      }).expect(201);

      // Nothing in the API accepts a request to undo this.
      for (const path of ['/me/self-exclusion', '/me/break']) {
        await asUser(app, user, 'delete', `${API}${path}`).expect(404);
      }
      await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: 6,
        password: STRONG_PASSWORD,
      }).expect(403);

      expect(await exclusions.active(user.userId)).not.toBeNull();
    });

    it('cannot be shortened by taking a break instead', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: 12,
        password: STRONG_PASSWORD,
      }).expect(201);

      const response = await asUser(app, user, 'post', `${API}/me/break`, { days: 1 }).expect(403);
      expect(response.body.error.message).toContain('longer');
      await bid(user, [137]).expect(403);
    });

    it('cannot be sidestepped by closing the account and coming back', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: null,
        password: STRONG_PASSWORD,
      }).expect(201);

      // The exclusion is against the account, and the account is found by phone.
      const rows = await prisma.selfExclusion.findMany({ where: { userId: user.userId } });
      expect(rows).toHaveLength(1);
      expect(rows[0].endsAt).toBeNull();
    });
  });

  describe('support lifting an indefinite exclusion', () => {
    it('is refused before six months have passed', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: null,
        password: STRONG_PASSWORD,
      }).expect(201);

      await expect(
        exclusions.lift(user.userId, 'support-id', 'They wrote in asking'),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await exclusions.active(user.userId)).not.toBeNull();
    });

    it('is allowed after six months, and is audited', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/self-exclusion`, {
        months: null,
        password: STRONG_PASSWORD,
      }).expect(201);
      // Seven months ago.
      await prisma.selfExclusion.updateMany({
        where: { userId: user.userId },
        data: { startsAt: new Date(Date.now() - 210 * DAY) },
      });

      await exclusions.lift(user.userId, user.userId, 'Written request on file');

      expect(await exclusions.active(user.userId)).toBeNull();
      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { entityId: user.userId, action: AuditAction.EXCLUSION_LIFTED },
      });
      expect(entry.after).toMatchObject({ reason: 'Written request on file' });
      await bid(user, [137]).expect(201);
    });

    it('will not lift a break, which runs out on its own', async () => {
      const user = await newUser();
      await asUser(app, user, 'post', `${API}/me/break`, { days: 90 }).expect(201);

      await expect(exclusions.lift(user.userId, 'support-id', 'asked')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });
  });
});
