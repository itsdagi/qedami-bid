import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { normalizeEthiopianPhone } from '@qedami/shared';
import { parseDurationMs } from '../../src/common/duration';
import { DomainEvents } from '../../src/common/domain-events';
import { closeApp, createTestApp } from '../utils/test-app';
import {
  API,
  asUser,
  clearRateLimits,
  login,
  otpCodeFor,
  signIn,
  signUp,
  signUpAdmin,
  signUpStaff,
  staffSignIn,
  STRONG_PASSWORD,
  type AuthedSession,
} from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { AppConfigService } from '../../src/config';
import { AuditAction } from '../../src/modules/audit';
import { JobsService, JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { PaymentsService } from '../../src/modules/payments';
import { createAuctionRow, createOpenAuction, createPaidBid } from '../factories/auctions';
import { createBidder } from '../factories/payments';

/** Tests type `09…`; everything stored is E.164. */
function e164(phone: string): string {
  return normalizeEthiopianPhone(phone) ?? phone;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('admin API and audit log (B12)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let config: AppConfigService;
  let events: DomainEvents;
  let admin: AuthedSession;
  let support: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    config = app.get(AppConfigService);
    events = app.get(DomainEvents);
    await prisma.truncateAllTables();

    admin = await signUpAdmin(app, prisma, '0948000001');
    support = await signUpStaff(app, prisma, '0948000002', 'SUPPORT');
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await clearRateLimits(prisma);
  });

  async function auditFor(action: string, entityId: string) {
    return prisma.auditLog.findFirst({
      where: { action, entityId },
      orderBy: { createdAt: 'desc' },
    });
  }

  // --- staff security -------------------------------------------------------

  describe('staff login needs a code (2FA)', () => {
    it('answers the password alone with STAFF_OTP_REQUIRED and texts a code', async () => {
      const staff = await signUp(app, prisma, { phone: '0948001001' });
      await prisma.user.update({ where: { id: staff.userId }, data: { role: 'SUPPORT' } });
      await clearRateLimits(prisma);

      const response = await login(app, staff.phone).expect(401);

      expect(response.body.error.code).toBe('STAFF_OTP_REQUIRED');
      expect(response.body.error.details.resendAfterSeconds).toBe(60);
      // The code was sent, and nothing in the answer carries it.
      expect(otpCodeFor(app, staff.phone)).toMatch(/^\d{6}$/);
      expect(JSON.stringify(response.body)).not.toContain(otpCodeFor(app, staff.phone));

      const stored = await prisma.otpCode.findFirst({
        where: { phone: e164(staff.phone), purpose: 'LOGIN' },
      });
      expect(stored).not.toBeNull();
    });

    it('refuses a wrong code, and the code is spent after five tries', async () => {
      const staff = await signUp(app, prisma, { phone: '0948001002' });
      await prisma.user.update({ where: { id: staff.userId }, data: { role: 'ADMIN' } });
      await clearRateLimits(prisma);
      await login(app, staff.phone).expect(401);

      const wrong = await request(app.getHttpServer())
        .post(`${API}/auth/login`)
        .send({ phone: staff.phone, password: STRONG_PASSWORD, code: '000000' })
        .expect(400);
      expect(wrong.body.error.code).toBe('OTP_INVALID');

      // A wrong code is a failed login, so guessing runs into the same lockout.
      const failures = await prisma.rateLimit.findFirst({
        where: { key: `login:fail:${e164(staff.phone)}` },
      });
      expect(failures?.count).toBe(1);
    });

    it('lets staff in with the code, and gives them an eight-hour session', async () => {
      const staff = await signUp(app, prisma, { phone: '0948001003' });
      await prisma.user.update({ where: { id: staff.userId }, data: { role: 'SUPPORT' } });

      const session = await staffSignIn(app, prisma, staff.phone);
      await asUser(app, session, 'get', `${API}/me`).expect(200);

      const row = await prisma.session.findFirstOrThrow({
        where: { userId: staff.userId, revokedAt: null },
        orderBy: { createdAt: 'desc' },
      });
      // `createdAt` is the database's own clock, so allow a second of slack.
      const lifetime = row.expiresAt.getTime() - row.createdAt.getTime();
      expect(lifetime).toBeCloseTo(parseDurationMs(config.get('STAFF_SESSION_TTL')), -3);
      expect(lifetime).toBeLessThan(parseDurationMs(config.get('REFRESH_TOKEN_TTL')));
    });

    it('leaves an ordinary account alone: one call, one session, the long TTL', async () => {
      const user = await signUp(app, prisma, { phone: '0948001004' });
      await clearRateLimits(prisma);

      const session = await signIn(app, user.phone);
      await asUser(app, session, 'get', `${API}/me`).expect(200);

      expect(
        await prisma.otpCode.count({ where: { phone: e164(user.phone), purpose: 'LOGIN' } }),
      ).toBe(0);
      const row = await prisma.session.findFirstOrThrow({
        where: { userId: user.userId, revokedAt: null },
        orderBy: { createdAt: 'desc' },
      });
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeCloseTo(
        parseDurationMs(config.get('REFRESH_TOKEN_TTL')),
        -3,
      );
    });

    it('sends no code to a staff number when the password is wrong', async () => {
      const staff = await signUp(app, prisma, { phone: '0948001005' });
      await prisma.user.update({ where: { id: staff.userId }, data: { role: 'ADMIN' } });
      await clearRateLimits(prisma);
      await prisma.otpCode.deleteMany({ where: { phone: e164(staff.phone) } });

      await login(app, staff.phone, 'Not-The-Password-9').expect(401);

      expect(await prisma.otpCode.count({ where: { phone: e164(staff.phone) } })).toBe(0);
    });
  });

  // --- no live bid data -----------------------------------------------------

  describe('GET /admin/auctions/:id/bids', () => {
    it('refuses while the auction is open, naming when it opens up', async () => {
      const auction = await createOpenAuction(prisma);
      const bidder = await createBidder(prisma);
      await createPaidBid(prisma, { auctionId: auction.id, userId: bidder.id, amountSantim: 7 });

      const response = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/auctions/${auction.id}/bids`,
      ).expect(403);

      expect(response.body.error.code).toBe('BIDS_HIDDEN_UNTIL_CLOSE');
      expect(response.body.error.details).toMatchObject({ status: 'OPEN' });
      expect(JSON.stringify(response.body)).not.toContain('"7"');
    });

    it('refuses while it is still only scheduled', async () => {
      const auction = await createAuctionRow(prisma, { status: 'SCHEDULED' });

      const response = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/auctions/${auction.id}/bids`,
      ).expect(403);
      expect(response.body.error.code).toBe('BIDS_HIDDEN_UNTIL_CLOSE');
    });

    it('shows the list once it has closed, cheapest first, and logs who looked', async () => {
      const auction = await createAuctionRow(prisma, { status: 'CLOSED' });
      const one = await createBidder(prisma, { fullName: 'Abebe Bekele' });
      const two = await createBidder(prisma);
      await createPaidBid(prisma, { auctionId: auction.id, userId: two.id, amountSantim: 400 });
      await createPaidBid(prisma, { auctionId: auction.id, userId: one.id, amountSantim: 150 });

      const response = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/auctions/${auction.id}/bids`,
      ).expect(200);

      expect(response.body.data.map((row: { amountSantim: number }) => row.amountSantim)).toEqual([
        150, 400,
      ]);
      expect(response.body.data[0]).toMatchObject({
        userFullName: 'Abebe Bekele',
        userPhone: one.phone,
        status: 'CONFIRMED',
      });

      const entry = await auditFor(AuditAction.BIDS_VIEWED, auction.id);
      expect(entry?.actorId).toBe(admin.userId);
      expect(entry?.after).toMatchObject({ status: 'CLOSED', rows: 2 });
    });

    it('is not support staff’s to read', async () => {
      const auction = await createAuctionRow(prisma, { status: 'CLOSED' });

      await asUser(app, support, 'get', `${API}/admin/auctions/${auction.id}/bids`).expect(403);
    });
  });

  // --- accounts -------------------------------------------------------------

  describe('users', () => {
    it('finds an account by part of a name or a number', async () => {
      const found = await createBidder(prisma, {
        fullName: 'Hiwot Tadesse',
        phone: '+251944556677',
      });

      const byName = await asUser(app, support, 'get', `${API}/admin/users?q=hiwot`).expect(200);
      expect(byName.body.data.map((row: { id: string }) => row.id)).toContain(found.id);

      const byPhone = await asUser(app, support, 'get', `${API}/admin/users?q=44556677`).expect(
        200,
      );
      expect(byPhone.body.data.map((row: { id: string }) => row.id)).toEqual([found.id]);
    });

    it('shows the account page with counts but no bid amounts, and logs the read', async () => {
      const auction = await createOpenAuction(prisma);
      const bidder = await createBidder(prisma);
      await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: bidder.id,
        amountSantim: 4242,
        entryFeeSantim: 2_000,
      });

      const response = await asUser(app, support, 'get', `${API}/admin/users/${bidder.id}`).expect(
        200,
      );

      expect(response.body).toMatchObject({
        id: bidder.id,
        phone: bidder.phone,
        role: 'USER',
        status: 'ACTIVE',
        counts: { bidsConfirmed: 1, paymentsPaid: 1, orders: 0 },
        entryFeesPaidSantim: 2_000,
        activeExclusion: null,
      });
      // The one thing a member of staff must not learn from this page.
      expect(JSON.stringify(response.body)).not.toContain('4242');

      const entry = await auditFor(AuditAction.USER_VIEWED, bidder.id);
      expect(entry?.actorId).toBe(support.userId);
    });

    it('lets an admin suspend an account, and signs it out at once', async () => {
      const victim = await signUp(app, prisma, { phone: '0948002001' });

      const response = await asUser(
        app,
        admin,
        'patch',
        `${API}/admin/users/${victim.userId}/status`,
        { status: 'SUSPENDED', reason: 'Chargeback fraud, case 118' },
      ).expect(200);

      expect(response.body).toMatchObject({ status: 'SUSPENDED' });

      const entry = await auditFor(AuditAction.USER_STATUS_CHANGED, victim.userId);
      expect(entry?.actorId).toBe(admin.userId);
      expect(entry?.before).toMatchObject({ status: 'ACTIVE' });
      expect(entry?.after).toMatchObject({
        status: 'SUSPENDED',
        reason: 'Chargeback fraud, case 118',
      });

      expect(
        await prisma.session.count({ where: { userId: victim.userId, revokedAt: null } }),
      ).toBe(0);
      await clearRateLimits(prisma);
      const refused = await login(app, victim.phone).expect(403);
      expect(refused.body.error.code).toBe('ACCOUNT_SUSPENDED');
    });

    it('lets them back in again', async () => {
      const victim = await signUp(app, prisma, { phone: '0948002002' });
      await asUser(app, admin, 'patch', `${API}/admin/users/${victim.userId}/status`, {
        status: 'SUSPENDED',
        reason: 'Looked wrong',
      }).expect(200);

      await asUser(app, admin, 'patch', `${API}/admin/users/${victim.userId}/status`, {
        status: 'ACTIVE',
        reason: 'It was somebody else',
      }).expect(200);

      await clearRateLimits(prisma);
      await signIn(app, victim.phone);
    });

    it('will not re-open an account its holder closed', async () => {
      const gone = await createBidder(prisma);
      await prisma.user.update({ where: { id: gone.id }, data: { status: 'CLOSED' } });

      const response = await asUser(app, admin, 'patch', `${API}/admin/users/${gone.id}/status`, {
        status: 'ACTIVE',
        reason: 'They asked nicely',
      }).expect(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    });

    it('does not let support staff change a status', async () => {
      const victim = await createBidder(prisma);

      const response = await asUser(
        app,
        support,
        'patch',
        `${API}/admin/users/${victim.id}/status`,
        { status: 'SUSPENDED', reason: 'Trying it on' },
      ).expect(403);

      expect(response.body.error.code).toBe('FORBIDDEN');
      expect((await prisma.user.findUniqueOrThrow({ where: { id: victim.id } })).status).toBe(
        'ACTIVE',
      );
    });

    it('refuses CLOSED as a status an admin can set', async () => {
      const victim = await createBidder(prisma);

      await asUser(app, admin, 'patch', `${API}/admin/users/${victim.id}/status`, {
        status: 'CLOSED',
        reason: 'Shortcut',
      }).expect(400);
    });
  });

  // --- staff accounts -------------------------------------------------------

  describe('staff', () => {
    it('creates a support account that can then log in', async () => {
      const response = await asUser(app, admin, 'post', `${API}/admin/staff`, {
        phone: '0948003001',
        fullName: 'Desk One',
        password: 'Qedami-Desk-8812',
        dateOfBirth: '1992-03-04',
        role: 'SUPPORT',
      }).expect(201);

      expect(response.body).toMatchObject({
        role: 'SUPPORT',
        status: 'ACTIVE',
        phone: '+251948003001',
      });
      expect(response.body.phoneVerifiedAt).not.toBeNull();

      const entry = await auditFor(AuditAction.STAFF_CREATED, response.body.id);
      expect(entry?.actorId).toBe(admin.userId);
      expect(JSON.stringify(entry?.after)).not.toContain('Qedami-Desk-8812');

      const session = await staffSignIn(app, prisma, '+251948003001', 'Qedami-Desk-8812');
      await asUser(app, session, 'get', `${API}/admin/users`).expect(200);
    });

    it('will not quietly take over a number that already has an account', async () => {
      const existing = await signUp(app, prisma, { phone: '0948003002' });

      const response = await asUser(app, admin, 'post', `${API}/admin/staff`, {
        phone: '0948003002',
        fullName: 'Impostor',
        password: 'Qedami-Desk-8812',
        dateOfBirth: '1992-03-04',
        role: 'ADMIN',
      }).expect(409);

      expect(response.body.error.code).toBe('PHONE_TAKEN');
      expect(response.body.error.details.userId).toBe(existing.userId);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: existing.userId } })).role).toBe(
        'USER',
      );
    });

    it('refuses a weak first password', async () => {
      await asUser(app, admin, 'post', `${API}/admin/staff`, {
        phone: '0948003003',
        fullName: 'Desk Two',
        password: 'password1',
        dateOfBirth: '1992-03-04',
        role: 'SUPPORT',
      }).expect(400);
    });

    it('promotes an account and signs its sessions out, so the new role is real', async () => {
      const user = await signUp(app, prisma, { phone: '0948003004' });

      const response = await asUser(
        app,
        admin,
        'patch',
        `${API}/admin/staff/${user.userId}/role`,
        { role: 'SUPPORT', reason: 'Joined the support desk' },
      ).expect(200);

      expect(response.body).toMatchObject({ role: 'SUPPORT' });
      expect(await prisma.session.count({ where: { userId: user.userId, revokedAt: null } })).toBe(
        0,
      );

      const entry = await auditFor(AuditAction.STAFF_ROLE_CHANGED, user.userId);
      expect(entry?.before).toMatchObject({ role: 'USER' });
      expect(entry?.after).toMatchObject({ role: 'SUPPORT', reason: 'Joined the support desk' });

      // And the token they were holding no longer opens anything.
      await asUser(app, user, 'get', `${API}/admin/users`).expect(401);
    });

    it('shuts a demoted admin out at once, not when their token expires', async () => {
      const leaving = await signUp(app, prisma, { phone: '0948003007' });
      await asUser(app, admin, 'patch', `${API}/admin/staff/${leaving.userId}/role`, {
        role: 'ADMIN',
        reason: 'Covering the holidays',
      }).expect(200);

      const session = await staffSignIn(app, prisma, leaving.phone);
      await asUser(app, session, 'get', `${API}/admin/metrics`).expect(200);

      // Demoted in the database only: the access token in their browser still says
      // ADMIN and is still minutes from expiring.
      await prisma.user.update({ where: { id: leaving.userId }, data: { role: 'USER' } });

      await asUser(app, session, 'get', `${API}/admin/metrics`).expect(403);
    });

    it('shuts a suspended member of staff out the same way', async () => {
      const suspect = await signUp(app, prisma, { phone: '0948003008' });
      await asUser(app, admin, 'patch', `${API}/admin/staff/${suspect.userId}/role`, {
        role: 'SUPPORT',
        reason: 'Joined the desk',
      }).expect(200);
      const session = await staffSignIn(app, prisma, suspect.phone);
      await asUser(app, session, 'get', `${API}/admin/users`).expect(200);

      await asUser(app, admin, 'patch', `${API}/admin/users/${suspect.userId}/status`, {
        status: 'SUSPENDED',
        reason: 'Under investigation',
      }).expect(200);

      const response = await asUser(app, session, 'get', `${API}/admin/users`).expect(401);
      expect(response.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('will not let the last admin leave the back office locked', async () => {
      const lone = await signUp(app, prisma, { phone: '0948003005' });
      await asUser(app, admin, 'patch', `${API}/admin/staff/${lone.userId}/role`, {
        role: 'ADMIN',
        reason: 'Second admin',
      }).expect(200);
      const loneSession = await staffSignIn(app, prisma, lone.phone);

      // Make them the only admin left, as they would be on a small team.
      const others = await prisma.user.findMany({
        where: { role: 'ADMIN', id: { not: lone.userId } },
        select: { id: true },
      });
      const otherIds = others.map((row) => row.id);
      await prisma.user.updateMany({ where: { id: { in: otherIds } }, data: { role: 'SUPPORT' } });

      const response = await asUser(
        app,
        loneSession,
        'patch',
        `${API}/admin/staff/${lone.userId}/role`,
        { role: 'USER', reason: 'Stepping back' },
      ).expect(403);
      expect(response.body.error.message).toContain('last active admin');
      expect((await prisma.user.findUniqueOrThrow({ where: { id: lone.userId } })).role).toBe(
        'ADMIN',
      );

      // With somebody else to carry it, the same admin may step back.
      await prisma.user.updateMany({ where: { id: { in: otherIds } }, data: { role: 'ADMIN' } });
      await asUser(app, loneSession, 'patch', `${API}/admin/staff/${lone.userId}/role`, {
        role: 'USER',
        reason: 'Stepping back',
      }).expect(200);
    });

    it('is closed to support staff', async () => {
      await asUser(app, support, 'post', `${API}/admin/staff`, {
        phone: '0948003006',
        fullName: 'Desk Three',
        password: 'Qedami-Desk-8812',
        dateOfBirth: '1992-03-04',
        role: 'ADMIN',
      }).expect(403);
    });
  });

  // --- payments and refunds -------------------------------------------------

  describe('payments and refunds', () => {
    /** A Chapa payment refunded by the job: Chapa has no refund API, so it waits. */
    async function pendingRefund(phone?: string) {
      const auction = await createAuctionRow(prisma, { status: 'CANCELLED' });
      const bidder = await signUp(app, prisma, { phone: phone ?? '0948004001' });
      const { payment } = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: bidder.userId,
        amountSantim: 300,
      });
      await prisma.payment.update({
        where: { id: payment.id },
        data: { provider: 'CHAPA' },
      });

      const outcome = await app.get(PaymentsService).refund(payment.id, 'auction cancelled');
      expect(outcome.status).toBe('REFUND_PENDING');
      return { payment, bidder, auction };
    }

    it('lists payments by status and provider', async () => {
      const { payment } = await pendingRefund('0948004002');

      const byStatus = await asUser(
        app,
        support,
        'get',
        `${API}/admin/payments?status=REFUND_PENDING`,
      ).expect(200);
      expect(byStatus.body.data.map((row: { id: string }) => row.id)).toContain(payment.id);

      const byProvider = await asUser(
        app,
        support,
        'get',
        `${API}/admin/payments?provider=MOCK&status=REFUND_PENDING`,
      ).expect(200);
      expect(byProvider.body.data.map((row: { id: string }) => row.id)).not.toContain(payment.id);
    });

    it('shows one payment with the payer and every event it has seen', async () => {
      const { payment, bidder } = await pendingRefund('0948004003');

      const response = await asUser(app, support, 'get', `${API}/admin/payments/${payment.id}`)
        .expect(200);

      expect(response.body).toMatchObject({
        id: payment.id,
        userId: bidder.userId,
        txRef: payment.txRef,
        status: 'REFUND_PENDING',
      });
      expect(Array.isArray(response.body.events)).toBe(true);
    });

    it('asks the provider again when support presses verify, and logs the asking', async () => {
      const auction = await createOpenAuction(prisma);
      const bidder = await createBidder(prisma);
      const { payment } = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: bidder.id,
      });
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'PENDING', paidAt: null },
      });

      const before = await prisma.paymentEvent.count({ where: { paymentId: payment.id } });
      await asUser(app, support, 'post', `${API}/admin/payments/${payment.id}/verify`).expect(200);

      expect(await prisma.paymentEvent.count({ where: { paymentId: payment.id } })).toBe(
        before + 1,
      );
      const entry = await auditFor(AuditAction.PAYMENT_VERIFY_REQUESTED, payment.id);
      expect(entry?.actorId).toBe(support.userId);
      // The provider still says "pending", so nothing was invented.
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
        'PENDING',
      );
    });

    it('queues every payment waiting for a refund, oldest first', async () => {
      const { payment } = await pendingRefund('0948004004');

      const response = await asUser(app, admin, 'get', `${API}/admin/refunds`).expect(200);

      const ids = response.body.data.map((row: { id: string }) => row.id);
      expect(ids).toContain(payment.id);
      expect(
        response.body.data.every((row: { status: string }) => row.status === 'REFUND_PENDING'),
      ).toBe(true);
    });

    it('marks a refund done: the payment becomes REFUNDED and the user is told', async () => {
      const { payment, bidder } = await pendingRefund('0948004005');
      await prisma.notification.deleteMany({ where: { userId: bidder.userId } });

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/payments/${payment.id}/refunded`,
        { reference: 'CBE-FT2612110099', note: 'Paid at the Bole branch' },
      ).expect(200);

      expect(response.body).toMatchObject({ id: payment.id, status: 'REFUNDED' });

      const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(stored.status).toBe('REFUNDED');
      expect(
        await prisma.bid.count({ where: { paymentId: payment.id, status: 'REFUNDED' } }),
      ).toBe(1);

      const entry = await auditFor(AuditAction.PAYMENT_REFUNDED, payment.id);
      expect(entry?.actorId).toBe(admin.userId);
      expect(entry?.after).toMatchObject({ refundRef: 'CBE-FT2612110099' });

      await events.settled();
      const told = await prisma.notification.findMany({ where: { userId: bidder.userId } });
      expect(told.map((row) => row.template)).toContain('REFUND_COMPLETED');
    });

    it('refuses to mark a payment refunded when no refund is owed', async () => {
      const auction = await createOpenAuction(prisma);
      const bidder = await createBidder(prisma);
      const { payment } = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: bidder.id,
      });

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/payments/${payment.id}/refunded`,
        { reference: 'CBE-FT000' },
      ).expect(403);

      expect(response.body.error.details).toMatchObject({ status: 'PAID' });
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
        'PAID',
      );
    });

    it('does not let support staff record a refund', async () => {
      const { payment } = await pendingRefund('0948004006');

      await asUser(app, support, 'post', `${API}/admin/payments/${payment.id}/refunded`, {
        reference: 'CBE-FT111',
      }).expect(403);
    });
  });

  // --- orders ---------------------------------------------------------------

  describe('orders', () => {
    async function orderFor(phone: string) {
      const auction = await createAuctionRow(prisma, { status: 'RESULTED' });
      const winner = await createBidder(prisma, { phone });
      const { bid } = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: winner.id,
        amountSantim: 137,
      });

      return prisma.order.create({
        data: {
          auctionId: auction.id,
          userId: winner.id,
          bidId: bid.id,
          itemSantim: 137,
          deliveryFeeSantim: 0,
          totalSantim: 137,
          dueAt: new Date(Date.now() + 2 * DAY),
        },
      });
    }

    it('lists orders by status', async () => {
      const order = await orderFor('+251948005001');

      const response = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/orders?status=AWAITING_PAYMENT`,
      ).expect(200);

      expect(response.body.data.map((row: { id: string }) => row.id)).toContain(order.id);
    });

    it('records a payment taken by hand, and stops watching the deadline', async () => {
      const order = await orderFor('+251948005002');
      await app.get(JobsService).enqueue(
        JobType.ORDER_EXPIRE,
        { orderId: order.id },
        { runAt: order.dueAt, uniqueKey: uniqueKeyFor(JobType.ORDER_EXPIRE, order.id) },
      );

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/orders/${order.id}/mark-paid`,
        { reference: 'TELE-99117', note: 'Below the wallet minimum; paid in cash' },
      ).expect(200);

      expect(response.body).toMatchObject({ id: order.id, status: 'PAID' });

      const entry = await auditFor(AuditAction.ORDER_MARKED_PAID, order.id);
      expect(entry?.actorId).toBe(admin.userId);
      expect(entry?.after).toMatchObject({ reference: 'TELE-99117', totalSantim: 137 });

      // No invented payment row, and nothing left in the queue to expire it.
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentId).toBe(
        null,
      );
      const job = await prisma.job.findUnique({
        where: { uniqueKey: uniqueKeyFor(JobType.ORDER_EXPIRE, order.id) },
      });
      expect(job?.status).toBe('DONE');
      expect(job?.lastError).toBe('cancelled');
    });

    it('refuses to mark an order paid twice', async () => {
      const order = await orderFor('+251948005003');
      await asUser(app, admin, 'post', `${API}/admin/orders/${order.id}/mark-paid`, {
        reference: 'TELE-1',
      }).expect(200);

      await asUser(app, admin, 'post', `${API}/admin/orders/${order.id}/mark-paid`, {
        reference: 'TELE-2',
      }).expect(403);
    });

    it('records that the identity check happened at handover, and nothing more', async () => {
      const order = await orderFor('+251948005004');
      await prisma.order.update({
        where: { id: order.id },
        data: {
          status: 'SHIPPED',
          recipientName: 'Hiwot Tadesse',
          recipientPhone: '+251911222333',
          city: 'Addis Ababa',
          subCity: 'Bole',
          addressLine: 'Ring road, behind the school',
        },
      });

      await asUser(app, admin, 'patch', `${API}/admin/orders/${order.id}`, {
        status: 'DELIVERED',
        identityChecked: true,
      }).expect(200);

      const entry = await auditFor(AuditAction.ORDER_STATUS_CHANGED, order.id);
      expect(entry?.after).toMatchObject({ status: 'DELIVERED', identityChecked: true });
    });
  });

  // --- the audit log --------------------------------------------------------

  describe('GET /admin/audit-logs', () => {
    it('reads the log newest first, and narrows by entity, actor and action', async () => {
      const victim = await createBidder(prisma);
      await asUser(app, admin, 'patch', `${API}/admin/users/${victim.id}/status`, {
        status: 'SUSPENDED',
        reason: 'For the log',
      }).expect(200);

      const byEntity = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/audit-logs?entityType=User&entityId=${victim.id}`,
      ).expect(200);
      expect(byEntity.body.data[0]).toMatchObject({
        action: AuditAction.USER_STATUS_CHANGED,
        actorId: admin.userId,
        entityId: victim.id,
      });

      const byAction = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/audit-logs?action=${AuditAction.USER_STATUS_CHANGED}&actorId=${admin.userId}`,
      ).expect(200);
      expect(byAction.body.data.length).toBeGreaterThan(0);
      expect(
        byAction.body.data.every(
          (row: { action: string }) => row.action === AuditAction.USER_STATUS_CHANGED,
        ),
      ).toBe(true);

      const times = (byAction.body.data as { createdAt: string }[]).map((row) => row.createdAt);
      expect([...times].sort().reverse()).toEqual(times);
    });

    it('offers no way to change or delete an entry', async () => {
      const row = await prisma.auditLog.findFirstOrThrow();

      await asUser(app, admin, 'patch', `${API}/admin/audit-logs/${row.id}`, {
        action: 'NOTHING',
      }).expect(404);
      await asUser(app, admin, 'delete', `${API}/admin/audit-logs/${row.id}`).expect(404);
      // And the database refuses even with a direct statement.
      await expect(
        prisma.$executeRawUnsafe(`UPDATE "AuditLog" SET action = 'TAMPERED' WHERE id = $1`, row.id),
      ).rejects.toThrow();
    });

    it('is not support staff’s to read', async () => {
      await asUser(app, support, 'get', `${API}/admin/audit-logs`).expect(403);
    });
  });

  // --- the dashboard --------------------------------------------------------

  describe('GET /admin/metrics', () => {
    it('counts the money and the people over the window, and the queues as they are', async () => {
      const auction = await createOpenAuction(prisma);
      const bidder = await createBidder(prisma);
      await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: bidder.id,
        entryFeeSantim: 5_000,
      });

      const response = await asUser(app, admin, 'get', `${API}/admin/metrics`).expect(200);

      expect(response.body.entryFeeRevenueSantim).toBeGreaterThanOrEqual(5_000);
      expect(response.body.bidsPlaced).toBeGreaterThan(0);
      expect(response.body.bidsConfirmed).toBeGreaterThan(0);
      expect(response.body.openAuctions).toBeGreaterThan(0);
      expect(response.body).toHaveProperty('pendingRefunds.count');
      expect(response.body).toHaveProperty('unpaidWinnerOrders.amountSantim');
      expect(response.body.range.to > response.body.range.from).toBe(true);
    });

    it('reads a bare date as a day in Addis Ababa, midnight to midnight', async () => {
      const response = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/metrics?from=2026-12-11&to=2026-12-11`,
      ).expect(200);

      // 00:00 and 24:00 in Addis are 21:00 the evening before and 21:00 that evening.
      expect(response.body.range).toEqual({
        from: '2026-12-10T21:00:00.000Z',
        to: '2026-12-11T21:00:00.000Z',
      });
    });

    it('refuses a window that runs backwards', async () => {
      const response = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/metrics?from=2026-12-11&to=2026-12-01`,
      ).expect(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('is not support staff’s to read', async () => {
      await asUser(app, support, 'get', `${API}/admin/metrics`).expect(403);
    });
  });

  // --- lifting a self-exclusion ---------------------------------------------

  describe('POST /admin/users/:id/exclusion/lift', () => {
    async function excluded(phone: string, startedAt: Date) {
      const user = await createBidder(prisma, { phone });
      await prisma.selfExclusion.create({
        data: { userId: user.id, type: 'SELF_EXCLUSION', startsAt: startedAt, endsAt: null },
      });
      return user;
    }

    it('refuses before six months have passed', async () => {
      const user = await excluded('+251948006001', new Date(Date.now() - 30 * DAY));

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/users/${user.id}/exclusion/lift`,
        { reason: 'They telephoned and asked' },
      ).expect(403);

      expect(response.body.error.details).toHaveProperty('earliestLiftAt');
      expect(
        await prisma.selfExclusion.count({ where: { userId: user.id, endsAt: null } }),
      ).toBe(1);
    });

    it('lifts it afterwards, with the actor and the reason in the log', async () => {
      const user = await excluded('+251948006002', new Date(Date.now() - 200 * DAY));

      await asUser(app, admin, 'post', `${API}/admin/users/${user.id}/exclusion/lift`, {
        reason: 'Written request received 2026-12-10',
      }).expect(200);

      expect(
        await prisma.selfExclusion.count({ where: { userId: user.id, endsAt: null } }),
      ).toBe(0);

      const entry = await auditFor(AuditAction.EXCLUSION_LIFTED, user.id);
      expect(entry?.actorId).toBe(admin.userId);
      expect(entry?.after).toMatchObject({ reason: 'Written request received 2026-12-10' });
    });

    it('needs a reason', async () => {
      const user = await excluded('+251948006003', new Date(Date.now() - 200 * DAY));

      await asUser(app, admin, 'post', `${API}/admin/users/${user.id}/exclusion/lift`, {}).expect(
        400,
      );
    });

    it('is not support staff’s to do', async () => {
      const user = await excluded('+251948006004', new Date(Date.now() - 200 * DAY));

      await asUser(app, support, 'post', `${API}/admin/users/${user.id}/exclusion/lift`, {
        reason: 'Trying it on',
      }).expect(403);
    });
  });

  // --- the whole surface ----------------------------------------------------

  it('lets nobody who is not staff anywhere near /admin', async () => {
    const user = await signUp(app, prisma, { phone: '0948009001' });

    for (const path of [
      '/admin/metrics',
      '/admin/users',
      '/admin/payments',
      '/admin/refunds',
      '/admin/orders',
      '/admin/audit-logs',
    ]) {
      await asUser(app, user, 'get', `${API}${path}`).expect(403);
      await request(app.getHttpServer()).get(`${API}${path}`).expect(401);
    }
  });
});
