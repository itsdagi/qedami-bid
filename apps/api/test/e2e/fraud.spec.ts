import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ErrorCode,
  FraudOutcome,
  FraudSeverity,
  FraudSignal,
  maskPhone,
} from '@qedami/shared';
import { FixedClock } from '../../src/common/clock';
import { DomainEvents } from '../../src/common/domain-events';
import { PrismaService } from '../../src/infra/prisma.service';
import { AuditAction } from '../../src/modules/audit';
import { hashDeviceId } from '../../src/modules/auth/sessions.service';
import {
  COVERAGE_RUN_LENGTH,
  FRAUD_LAST_SCAN_KEY,
  FraudJobs,
  FraudService,
  FraudSignalsService,
  IP_BURST_ACCOUNTS,
  SHARED_DEVICE_ACCOUNTS,
  SHARED_PAYER_ACCOUNTS,
  VELOCITY_BIDS,
  VELOCITY_MINUTES,
} from '../../src/modules/fraud';
import { CleanupJob } from '../../src/modules/security';
import { JobsService, JobType } from '../../src/modules/jobs';
import { MockProvider } from '../../src/modules/payments';
import { ResultsService } from '../../src/modules/results';
import { createAuctionRow, createPaidBid } from '../factories/auctions';
import { createBidder, createPendingPayment } from '../factories/payments';
import { closeApp, createTestApp } from '../utils/test-app';
import {
  API,
  asUser,
  clearRateLimits,
  signUp,
  signUpAdmin,
  signUpStaff,
  STRONG_PASSWORD,
  type AuthedSession,
} from '../utils/auth';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('security and anti-fraud (B13)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let fraud: FraudService;
  let signals: FraudSignalsService;
  let jobs: JobsService;
  let results: ResultsService;
  let admin: AuthedSession;
  let support: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    fraud = app.get(FraudService);
    signals = app.get(FraudSignalsService);
    jobs = app.get(JobsService);
    results = app.get(ResultsService);
    await prisma.truncateAllTables();

    admin = await signUpAdmin(app, prisma, '0949000001');
    support = await signUpStaff(app, prisma, '0949000002', 'SUPPORT');
  });

  afterAll(async () => {
    await closeApp(app);
  });

  /**
   * Every test starts from no evidence at all. The signals are queries over the whole
   * table, so one test's fixtures would otherwise be another's findings: the staff
   * accounts stay, but their sessions forget which device and address they came from.
   */
  beforeEach(async () => {
    await clearRateLimits(prisma);
    await prisma.fraudFlag.deleteMany({});
    await prisma.job.deleteMany({});
    await prisma.order.deleteMany({});
    await prisma.auctionResult.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.paymentEvent.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.auctionAmount.deleteMany({});
    await prisma.auctionStats.deleteMany({});
    await prisma.auction.deleteMany({});
    await prisma.session.updateMany({ data: { deviceHash: null, ip: null } });
  });

  /** Three fresh accounts with no sessions, for the signal queries to find. */
  async function bidders(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const user = await createBidder(prisma);
      ids.push(user.id);
    }
    return ids;
  }

  async function flagsFor(userId: string) {
    return prisma.fraudFlag.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
  }

  /**
   * A batch of bids written straight to the database, all under one settled payment —
   * a `Bid` needs a payment, and fifty real checkouts would prove nothing extra.
   */
  async function bulkBids(options: {
    auctionId: string;
    userId: string;
    count: number;
    firstAmount: number;
    status: 'CONFIRMED' | 'EXPIRED';
    createdAt: (index: number) => Date;
  }): Promise<void> {
    const payment = await prisma.payment.create({
      data: {
        userId: options.userId,
        purpose: 'ENTRY_FEE',
        provider: 'MOCK',
        amountSantim: 2_000 * options.count,
        status: 'PAID',
        txRef: `bulk-${randomUUID()}`,
        paidAt: new Date(),
        expiresAt: new Date(Date.now() + HOUR),
      },
    });

    await prisma.bid.createMany({
      data: Array.from({ length: options.count }, (_, index) => ({
        auctionId: options.auctionId,
        userId: options.userId,
        paymentId: payment.id,
        amountSantim: options.firstAmount + index,
        status: options.status,
        createdAt: options.createdAt(index),
      })),
    });
  }

  // --- shared payer ---------------------------------------------------------

  describe('shared payer', () => {
    const payer = '+251911777001';

    async function paidFrom(userIds: string[], auctionId: string, wallet = payer): Promise<void> {
      for (const [index, userId] of userIds.entries()) {
        await createPaidBid(prisma, {
          auctionId,
          userId,
          amountSantim: 500 + index,
          payerPhone: wallet,
        });
      }
    }

    it('flags every account one wallet paid for, at HIGH', async () => {
      const auction = await createAuctionRow(prisma);
      const group = await bidders(SHARED_PAYER_ACCOUNTS);
      await paidFrom(group, auction.id);

      expect(await signals.sharedPayer()).toBe(SHARED_PAYER_ACCOUNTS);

      for (const userId of group) {
        const [flag] = await flagsFor(userId);
        expect(flag).toMatchObject({
          signal: FraudSignal.SHARED_PAYER,
          severity: FraudSeverity.HIGH,
          outcome: null,
          reviewedAt: null,
        });
        // The wallet number is masked, even in a staff-only record.
        expect(flag.details).toMatchObject({ payerPhone: maskPhone(payer), accounts: 3 });
      }
    });

    it('leaves two accounts on one wallet alone — a family shares a phone', async () => {
      const auction = await createAuctionRow(prisma);
      const pair = await bidders(SHARED_PAYER_ACCOUNTS - 1);
      await paidFrom(pair, auction.id, '+251911777002');

      expect(await signals.sharedPayer()).toBe(0);
    });

    it('does not file the same finding twice while it is still open', async () => {
      const auction = await createAuctionRow(prisma);
      const group = await bidders(SHARED_PAYER_ACCOUNTS);
      await paidFrom(group, auction.id, '+251911777003');

      expect(await signals.sharedPayer()).toBe(SHARED_PAYER_ACCOUNTS);
      expect(await signals.sharedPayer()).toBe(0);
      expect(await flagsFor(group[0])).toHaveLength(1);
    });

    it('writes an audit entry nobody can edit away', async () => {
      const auction = await createAuctionRow(prisma);
      const group = await bidders(SHARED_PAYER_ACCOUNTS);
      await paidFrom(group, auction.id, '+251911777004');
      await signals.sharedPayer();

      const entry = await prisma.auditLog.findFirst({
        where: { action: AuditAction.FRAUD_FLAG_RAISED, entityId: group[0] },
      });
      expect(entry).toMatchObject({ actorId: null, entityType: 'User' });
      expect(entry?.after).toMatchObject({ signal: FraudSignal.SHARED_PAYER, severity: 'HIGH' });
    });
  });

  // --- shared device --------------------------------------------------------

  describe('shared device', () => {
    async function signedInFrom(deviceId: string, phones: string[]): Promise<string[]> {
      const ids: string[] = [];
      for (const phone of phones) {
        const session = await signUp(app, prisma, { phone });
        await prisma.session.updateMany({
          where: { userId: session.userId },
          data: { deviceHash: hashDeviceId(deviceId) },
        });
        ids.push(session.userId);
      }
      return ids;
    }

    it('keeps only the hash of the X-Device-Id header', async () => {
      const deviceId = 'device-abcdef-123456';
      const user = await signUp(app, prisma, { phone: '0949000100' });
      await clearRateLimits(prisma);

      await request(app.getHttpServer())
        .post(`${API}/auth/login`)
        .set('X-Device-Id', deviceId)
        .send({ phone: user.phone, password: STRONG_PASSWORD })
        .expect(200);

      const sessions = await prisma.session.findMany({
        where: { userId: user.userId, deviceHash: { not: null } },
        select: { deviceHash: true },
      });

      expect(sessions).toHaveLength(1);
      expect(sessions[0].deviceHash).toBe(hashDeviceId(deviceId));
      // 64 hex characters, and nothing resembling the value that was sent.
      expect(sessions[0].deviceHash).toMatch(/^[0-9a-f]{64}$/);
      expect(sessions[0].deviceHash).not.toContain('device');
    });

    it('flags three accounts on one device, at MEDIUM', async () => {
      const group = await signedInFrom('shared-tablet-1', [
        '0949000110',
        '0949000111',
        '0949000112',
      ]);
      expect(group).toHaveLength(SHARED_DEVICE_ACCOUNTS);

      expect(await signals.sharedDevice()).toBe(SHARED_DEVICE_ACCOUNTS);
      const [flag] = await flagsFor(group[0]);
      expect(flag).toMatchObject({
        signal: FraudSignal.SHARED_DEVICE,
        severity: FraudSeverity.MEDIUM,
      });
      // Eight characters of the hash, not the hash and not the identifier.
      expect(String((flag.details as { device: string }).device)).toHaveLength(8);
    });

    it('forgets a device nobody has used for thirty days', async () => {
      const group = await signedInFrom('old-tablet-1', [
        '0949000120',
        '0949000121',
        '0949000122',
      ]);
      await prisma.session.updateMany({
        where: { userId: { in: group } },
        data: { createdAt: new Date(Date.now() - 31 * DAY) },
      });

      expect(await signals.sharedDevice()).toBe(0);
    });
  });

  // --- shared IP burst ------------------------------------------------------

  describe('shared IP burst', () => {
    it('flags five accounts registered from one address in a day, at LOW', async () => {
      const ids: string[] = [];
      for (let index = 0; index < IP_BURST_ACCOUNTS; index += 1) {
        const session = await signUp(app, prisma, { phone: `094910000${index}` });
        ids.push(session.userId);
      }
      await prisma.session.updateMany({
        where: { userId: { in: ids } },
        data: { ip: '10.9.9.9' },
      });

      expect(await signals.ipBurst()).toBe(IP_BURST_ACCOUNTS);
      const [flag] = await flagsFor(ids[0]);
      expect(flag).toMatchObject({
        signal: FraudSignal.SHARED_IP_BURST,
        severity: FraudSeverity.LOW,
      });
      expect(flag.details).toMatchObject({ ip: '10.9.9.9', accounts: IP_BURST_ACCOUNTS });
    });

    it('does not count staff accounts as new registrations', async () => {
      // `admin` and `support` share this suite's address; neither is a bidder.
      await prisma.session.updateMany({
        where: { userId: { in: [admin.userId, support.userId] } },
        data: { ip: '10.8.8.8' },
      });

      expect(await signals.ipBurst()).toBe(0);
    });
  });

  // --- velocity -------------------------------------------------------------

  describe('velocity', () => {
    it('flags more than fifty bids in one auction inside ten minutes, at MEDIUM', async () => {
      const auction = await createAuctionRow(prisma, { maxBidSantim: 1_000_000 });
      const [userId] = await bidders(1);

      const now = Date.now();
      await bulkBids({
        auctionId: auction.id,
        userId,
        count: VELOCITY_BIDS + 1,
        firstAmount: 10_000,
        status: 'CONFIRMED',
        createdAt: (index) => new Date(now - (VELOCITY_MINUTES - 1) * MINUTE + index),
      });

      expect(await signals.velocity()).toBe(1);
      const [flag] = await flagsFor(userId);
      expect(flag).toMatchObject({
        signal: FraudSignal.VELOCITY,
        severity: FraudSeverity.MEDIUM,
      });
      expect(flag.details).toMatchObject({ auctionId: auction.id, windowMinutes: VELOCITY_MINUTES });
    });

    it('leaves the same bids alone when they are spread over an hour', async () => {
      const auction = await createAuctionRow(prisma, { maxBidSantim: 1_000_000 });
      const [userId] = await bidders(1);

      const now = Date.now();
      // One every minute: never more than ten inside any ten-minute window.
      await bulkBids({
        auctionId: auction.id,
        userId,
        count: VELOCITY_BIDS + 1,
        firstAmount: 20_000,
        status: 'CONFIRMED',
        createdAt: (index) => new Date(now - index * MINUTE),
      });

      expect(await signals.velocity()).toBe(0);
    });

    it('counts separately per auction', async () => {
      const [userId] = await bidders(1);
      const now = Date.now();

      for (const index of [0, 1]) {
        const auction = await createAuctionRow(prisma, { maxBidSantim: 1_000_000 });
        await bulkBids({
          auctionId: auction.id,
          userId,
          count: 30,
          firstAmount: 30_000 + index * 1_000,
          status: 'CONFIRMED',
          createdAt: (n) => new Date(now - MINUTE + n),
        });
      }

      // Sixty bids in a minute, but thirty in each auction: under the limit for both.
      expect(await signals.velocity()).toBe(0);
    });
  });

  // --- coordinated coverage -------------------------------------------------

  describe('coordinated coverage', () => {
    /** A group tied together by one wallet, each holding part of a run. */
    async function coveringGroup(
      auction: Auction,
      wallet: string,
      amountsPerUser: number[][],
    ): Promise<string[]> {
      const ids = await bidders(amountsPerUser.length);
      for (const [index, amounts] of amountsPerUser.entries()) {
        for (const amountSantim of amounts) {
          await createPaidBid(prisma, {
            auctionId: auction.id,
            userId: ids[index],
            amountSantim,
            payerPhone: wallet,
          });
        }
      }
      return ids;
    }

    it('flags a linked group that covers a run of low amounts together, at HIGH', async () => {
      const auction = await createAuctionRow(prisma);
      // 1,2 / 3,4 / 5 — five consecutive amounts, three accounts, one wallet.
      const group = await coveringGroup(auction, '+251911888001', [[1, 2], [3, 4], [5]]);

      expect(await signals.coordinatedCoverage()).toBe(group.length);
      const flags = await flagsFor(group[0]);
      const coverage = flags.find((flag) => flag.signal === FraudSignal.COORDINATED_COVERAGE);
      expect(coverage).toMatchObject({ severity: FraudSeverity.HIGH });
      expect(coverage?.details).toMatchObject({
        auctionId: auction.id,
        fromSantim: 1,
        toSantim: COVERAGE_RUN_LENGTH,
        consecutiveAmounts: COVERAGE_RUN_LENGTH,
      });
    });

    it('leaves a run one person holds on their own to the velocity rule', async () => {
      const auction = await createAuctionRow(prisma);
      // The whole run is one account's; the other two of the group bid elsewhere.
      await coveringGroup(auction, '+251911888002', [[1, 2, 3, 4, 5], [900], [901]]);

      expect(await signals.coordinatedCoverage()).toBe(0);
    });

    it('leaves a group with no run alone', async () => {
      const auction = await createAuctionRow(prisma);
      await coveringGroup(auction, '+251911888003', [[10], [40], [70]]);

      expect(await signals.coordinatedCoverage()).toBe(0);
    });
  });

  // --- payment mismatch -----------------------------------------------------

  describe('payment mismatch', () => {
    it('flags the holder of a payment whose figures never matched, at HIGH', async () => {
      const [userId] = await bidders(1);
      await prisma.payment.create({
        data: {
          userId,
          purpose: 'ENTRY_FEE',
          provider: 'MOCK',
          amountSantim: 2_000,
          status: 'FAILED',
          failureReason: 'AMOUNT_MISMATCH',
          txRef: `mismatch-${userId}`,
          expiresAt: new Date(Date.now() + HOUR),
        },
      });

      expect(await signals.paymentMismatch()).toBe(1);
      const [flag] = await flagsFor(userId);
      expect(flag).toMatchObject({
        signal: FraudSignal.PAYMENT_MISMATCH,
        severity: FraudSeverity.HIGH,
      });
    });

    it('leaves an ordinary failure alone', async () => {
      const [userId] = await bidders(1);
      await prisma.payment.create({
        data: {
          userId,
          purpose: 'ENTRY_FEE',
          provider: 'MOCK',
          amountSantim: 2_000,
          status: 'FAILED',
          failureReason: 'PROVIDER_FAILED',
          txRef: `declined-${userId}`,
          expiresAt: new Date(Date.now() + HOUR),
        },
      });

      expect(await signals.paymentMismatch()).toBe(0);
    });
  });

  // --- the effect on winning (B7) ------------------------------------------

  describe('a flagged bidder cannot win', () => {
    async function closedAuction(): Promise<Auction> {
      const closesAt = new Date(Date.now() - HOUR);
      return createAuctionRow(prisma, {
        status: 'CLOSED',
        startsAt: new Date(closesAt.getTime() - DAY),
        closesAt,
        resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      });
    }

    it('skips an account with an open HIGH flag and gives the win to the next', async () => {
      const auction = await closedAuction();
      const [flagged, clean] = await bidders(2);
      await createPaidBid(prisma, { auctionId: auction.id, userId: flagged, amountSantim: 137 });
      await createPaidBid(prisma, { auctionId: auction.id, userId: clean, amountSantim: 250 });

      await fraud.raise({
        userId: flagged,
        signal: FraudSignal.SHARED_PAYER,
        details: { accounts: 3 },
      });

      await results.settleAuction(auction.id);

      const result = await prisma.auctionResult.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(result.winnerUserId).toBe(clean);
      // The flagged bid still counted towards uniqueness: 137 is the winning amount
      // nobody may claim, so the win goes to the next unique amount.
      expect(result.winningAmountSantim).toBe(250);
    });

    it('lets them win again once an admin clears the flag', async () => {
      const auction = await closedAuction();
      const [flagged, clean] = await bidders(2);
      await createPaidBid(prisma, { auctionId: auction.id, userId: flagged, amountSantim: 137 });
      await createPaidBid(prisma, { auctionId: auction.id, userId: clean, amountSantim: 250 });

      const flag = await fraud.raise({
        userId: flagged,
        signal: FraudSignal.SHARED_PAYER,
        details: { accounts: 3 },
      });
      await asUser(app, admin, 'post', `${API}/admin/fraud-flags/${flag?.id}/review`, {
        outcome: FraudOutcome.CLEARED,
        note: 'Her brother paid; both accounts verified by telephone',
      }).expect(200);

      await results.settleAuction(auction.id);

      expect(
        (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
          .winnerUserId,
      ).toBe(flagged);
    });

    it('keeps an open MEDIUM flag out of it', async () => {
      const auction = await closedAuction();
      const [flagged, clean] = await bidders(2);
      await createPaidBid(prisma, { auctionId: auction.id, userId: flagged, amountSantim: 137 });
      await createPaidBid(prisma, { auctionId: auction.id, userId: clean, amountSantim: 250 });

      await fraud.raise({
        userId: flagged,
        signal: FraudSignal.SHARED_DEVICE,
        details: { accounts: 3 },
      });

      await results.settleAuction(auction.id);

      expect(
        (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
          .winnerUserId,
      ).toBe(flagged);
    });

    it('keeps a confirmed MEDIUM flag out for good', async () => {
      const auction = await closedAuction();
      const [flagged, clean] = await bidders(2);
      await createPaidBid(prisma, { auctionId: auction.id, userId: flagged, amountSantim: 137 });
      await createPaidBid(prisma, { auctionId: auction.id, userId: clean, amountSantim: 250 });

      const flag = await fraud.raise({
        userId: flagged,
        signal: FraudSignal.SHARED_DEVICE,
        details: { accounts: 3 },
      });
      await asUser(app, admin, 'post', `${API}/admin/fraud-flags/${flag?.id}/review`, {
        outcome: FraudOutcome.CONFIRMED,
      }).expect(200);

      await results.settleAuction(auction.id);

      expect(
        (await prisma.auctionResult.findUniqueOrThrow({ where: { auctionId: auction.id } }))
          .winnerUserId,
      ).toBe(clean);
    });
  });

  // --- the review desk ------------------------------------------------------

  describe('GET /admin/fraud-flags', () => {
    it('lists open flags newest first, and filters', async () => {
      const [one, two] = await bidders(2);
      await fraud.raise({ userId: one, signal: FraudSignal.SHARED_PAYER, details: {} });
      await fraud.raise({ userId: two, signal: FraudSignal.SHARED_DEVICE, details: {} });

      const all = await asUser(app, admin, 'get', `${API}/admin/fraud-flags`).expect(200);
      expect(all.body.items.map((item: { userId: string }) => item.userId)).toEqual([two, one]);
      expect(all.body.items[0]).toMatchObject({ open: true, outcome: null });

      const high = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/fraud-flags?severity=HIGH`,
      ).expect(200);
      expect(high.body.items.map((item: { userId: string }) => item.userId)).toEqual([one]);

      const mine = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/fraud-flags?userId=${two}`,
      ).expect(200);
      expect(mine.body.items).toHaveLength(1);
    });

    it('lets support read the queue but not decide', async () => {
      const [userId] = await bidders(1);
      const flag = await fraud.raise({
        userId,
        signal: FraudSignal.SHARED_PAYER,
        details: {},
      });

      await asUser(app, support, 'get', `${API}/admin/fraud-flags`).expect(200);
      await asUser(app, support, 'get', `${API}/admin/fraud-flags/${flag?.id}`).expect(200);

      const denied = await asUser(
        app,
        support,
        'post',
        `${API}/admin/fraud-flags/${flag?.id}/review`,
        { outcome: FraudOutcome.CLEARED },
      ).expect(403);
      expect(denied.body.error.code).toBe(ErrorCode.FORBIDDEN);
    });

    it('refuses a second decision on the same flag', async () => {
      const [userId] = await bidders(1);
      const flag = await fraud.raise({
        userId,
        signal: FraudSignal.VELOCITY,
        details: {},
      });

      const reviewed = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/fraud-flags/${flag?.id}/review`,
        { outcome: FraudOutcome.CONFIRMED, note: 'Scripted' },
      ).expect(200);
      expect(reviewed.body).toMatchObject({
        outcome: FraudOutcome.CONFIRMED,
        open: false,
        reviewedById: admin.userId,
      });
      expect(reviewed.body.details).toMatchObject({ reviewNote: 'Scripted' });

      await asUser(app, admin, 'post', `${API}/admin/fraud-flags/${flag?.id}/review`, {
        outcome: FraudOutcome.CLEARED,
      }).expect(403);
    });

    it('records the decision in the audit log', async () => {
      const [userId] = await bidders(1);
      const flag = await fraud.raise({
        userId,
        signal: FraudSignal.SHARED_PAYER,
        details: {},
      });
      await asUser(app, admin, 'post', `${API}/admin/fraud-flags/${flag?.id}/review`, {
        outcome: FraudOutcome.CLEARED,
        note: 'One household',
      }).expect(200);

      const entry = await prisma.auditLog.findFirst({
        where: { action: AuditAction.FRAUD_FLAG_REVIEWED, entityId: userId },
      });
      expect(entry).toMatchObject({ actorId: admin.userId });
      expect(entry?.after).toMatchObject({
        outcome: FraudOutcome.CLEARED,
        note: 'One household',
      });
    });

    it('shows the open count on the staff account page', async () => {
      const [userId] = await bidders(1);
      await fraud.raise({ userId, signal: FraudSignal.SHARED_PAYER, details: {} });
      await fraud.raise({ userId, signal: FraudSignal.SHARED_DEVICE, details: {} });

      const page = await asUser(app, admin, 'get', `${API}/admin/users/${userId}`).expect(200);
      expect(page.body.fraudFlags).toEqual({ open: 2, openHigh: 1 });
    });

    it('runs every signal on request, and twice changes nothing', async () => {
      const auction = await createAuctionRow(prisma);
      const group = await bidders(SHARED_PAYER_ACCOUNTS);
      for (const [index, userId] of group.entries()) {
        await createPaidBid(prisma, {
          auctionId: auction.id,
          userId,
          amountSantim: 700 + index,
          payerPhone: '+251911999001',
        });
      }

      const first = await asUser(app, admin, 'post', `${API}/admin/fraud-flags/scan`).expect(200);
      expect(first.body.sharedPayer).toBe(SHARED_PAYER_ACCOUNTS);

      const again = await asUser(app, admin, 'post', `${API}/admin/fraud-flags/scan`).expect(200);
      expect(again.body).toMatchObject({ sharedPayer: 0, coordinatedCoverage: 0 });
    });

    it('is closed to ordinary accounts and to strangers', async () => {
      const user = await signUp(app, prisma, { phone: '0949000200' });
      await asUser(app, user, 'get', `${API}/admin/fraud-flags`).expect(403);

      await request(app.getHttpServer()).get(`${API}/admin/fraud-flags`).expect(401);
    });
  });

  // --- the payment pipeline -------------------------------------------------

  describe('a confirmed payment', () => {
    /**
     * `bids.confirmed` is when a wallet number first attaches to an account and when
     * an auction's confirmed amounts move, so the shared-payer and coverage checks run
     * then rather than waiting for the night. The listener is narrowed to the account
     * that paid: the nightly scan groups the whole table, which is far too much work
     * to repeat on every webhook.
     */
    it('raises the shared-payer signal for the account that just paid', async () => {
      const auction = await createAuctionRow(prisma);
      const group = await bidders(SHARED_PAYER_ACCOUNTS);
      const wallet = '+251911666001';

      for (const [index, userId] of group.entries()) {
        await createPaidBid(prisma, {
          auctionId: auction.id,
          userId,
          amountSantim: 600 + index,
          payerPhone: wallet,
        });
      }

      await signals.onBidsConfirmed(group[0], auction.id);

      for (const userId of group) {
        const [flag] = await flagsFor(userId);
        expect(flag).toMatchObject({
          signal: FraudSignal.SHARED_PAYER,
          severity: FraudSeverity.HIGH,
        });
      }
    });

    it('finds coverage the moment the last amount of a run is confirmed', async () => {
      const auction = await createAuctionRow(prisma);
      // Three accounts, because two on one wallet are no group at all: a family
      // sharing a phone must not become a conspiracy.
      const [first, second, third] = await bidders(SHARED_PAYER_ACCOUNTS);
      const wallet = '+251911666002';

      const paid = (userId: string, amountSantim: number) =>
        createPaidBid(prisma, { auctionId: auction.id, userId, amountSantim, payerPhone: wallet });

      await paid(first, 1);
      await paid(first, 2);
      await paid(first, 3);
      await paid(third, 900);
      // Four consecutive amounts: one short of a run.
      await paid(second, 4);

      await signals.onBidsConfirmed(second, auction.id);
      expect((await flagsFor(second)).map((flag) => flag.signal)).not.toContain(
        FraudSignal.COORDINATED_COVERAGE,
      );

      await paid(second, 5);
      await signals.onBidsConfirmed(second, auction.id);

      const coverage = (await flagsFor(second)).find(
        (flag) => flag.signal === FraudSignal.COORDINATED_COVERAGE,
      );
      expect(coverage).toMatchObject({ severity: FraudSeverity.HIGH });
      expect(coverage?.details).toMatchObject({ fromSantim: 1, toSantim: 5, accounts: 2 });

      // The account that bid at 900 is outside the run, so it carries the wallet's
      // flag and not the coverage one.
      expect((await flagsFor(third)).map((flag) => flag.signal)).toEqual([
        FraudSignal.SHARED_PAYER,
      ]);
    });

    it('is wired to the payment webhook, and a signal never fails the payment', async () => {
      const events = app.get(DomainEvents);
      const auction = await createAuctionRow(prisma, {
        status: 'OPEN',
        startsAt: new Date(Date.now() - HOUR),
        closesAt: new Date(Date.now() + HOUR),
        resultsAt: new Date(Date.now() + 2 * HOUR),
      });
      const mock = app.get(MockProvider);
      mock.clear();

      const wallet = '+251911666003';
      const group = await bidders(SHARED_PAYER_ACCOUNTS - 1);

      // Two accounts already paid from this wallet; the third tips it over, through
      // the real webhook.
      for (const [index, userId] of group.entries()) {
        await createPaidBid(prisma, {
          auctionId: auction.id,
          userId,
          amountSantim: 800 + index,
          payerPhone: wallet,
        });
      }

      const payer = await createBidder(prisma);
      const payment = await createPendingPayment(prisma, {
        userId: payer.id,
        auctionId: auction.id,
        amountsSantim: [850],
      });
      mock.markPaid(payment.txRef, {
        amountSantim: payment.amountSantim,
        paidAt: new Date(),
        payerPhone: wallet,
      });

      await request(app.getHttpServer())
        .post(`${API}/payments/webhooks/mock`)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ tx_ref: payment.txRef, status: 'success' }))
        .expect(200);
      await events.settled();

      expect(
        (await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status,
      ).toBe('PAID');

      const [flag] = await flagsFor(payer.id);
      expect(flag).toMatchObject({
        signal: FraudSignal.SHARED_PAYER,
        severity: FraudSeverity.HIGH,
      });
    });

    it('files a HIGH flag in the same transaction as an amount mismatch', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'OPEN',
        startsAt: new Date(Date.now() - HOUR),
        closesAt: new Date(Date.now() + HOUR),
        resultsAt: new Date(Date.now() + 2 * HOUR),
      });
      const mock = app.get(MockProvider);
      mock.clear();

      const payer = await createBidder(prisma);
      const payment = await createPendingPayment(prisma, {
        userId: payer.id,
        auctionId: auction.id,
        amountsSantim: [137],
      });
      // The provider reports a figure that is not ours.
      mock.markPaid(payment.txRef, { amountSantim: 1, paidAt: new Date() });

      await request(app.getHttpServer())
        .post(`${API}/payments/webhooks/mock`)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ tx_ref: payment.txRef, status: 'success' }))
        .expect(200);

      const settled = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(settled).toMatchObject({ status: 'FAILED', failureReason: 'AMOUNT_MISMATCH' });

      const [flag] = await flagsFor(payer.id);
      expect(flag).toMatchObject({
        signal: FraudSignal.PAYMENT_MISMATCH,
        severity: FraudSeverity.HIGH,
      });
      expect(flag.details).toMatchObject({ paymentId: payment.id });
    });
  });

  // --- the bid endpoint -----------------------------------------------------

  describe('the bid endpoint', () => {
    it('raises velocity itself, without waiting for the night', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'OPEN',
        startsAt: new Date(Date.now() - HOUR),
        closesAt: new Date(Date.now() + HOUR),
        resultsAt: new Date(Date.now() + 2 * HOUR),
        maxBidSantim: 1_000_000,
      });
      const user = await signUp(app, prisma, { phone: '0949000300' });

      // Fifty bids already placed in the last minute, then one more through the API.
      await bulkBids({
        auctionId: auction.id,
        userId: user.userId,
        count: VELOCITY_BIDS,
        firstAmount: 50_000,
        status: 'EXPIRED',
        createdAt: () => new Date(Date.now() - MINUTE),
      });

      await asUser(app, user, 'post', `${API}/auctions/${auction.id}/bids`, {
        amountsSantim: [137],
      }).expect(201);

      const [flag] = await flagsFor(user.userId);
      expect(flag).toMatchObject({
        signal: FraudSignal.VELOCITY,
        severity: FraudSeverity.MEDIUM,
      });
    });
  });

  // --- the nightly job ------------------------------------------------------

  describe('fraud.nightly', () => {
    function jobAt(now: string): FraudJobs {
      return new FraudJobs(jobs, signals, prisma, new FixedClock(new Date(now)));
    }

    beforeEach(async () => {
      await prisma.systemState.deleteMany({ where: { key: FRAUD_LAST_SCAN_KEY } });
    });

    it('waits for two in the morning, Addis time', async () => {
      // 01:30 Addis Ababa is 22:30 UTC the day before.
      expect(await jobAt('2026-12-11T22:30:00.000Z').runIfDue()).toBe(false);
      expect(
        await prisma.systemState.findUnique({ where: { key: FRAUD_LAST_SCAN_KEY } }),
      ).toBeNull();
    });

    it('runs once a day, however many passes ask', async () => {
      // 02:05 Addis Ababa is 23:05 UTC the day before.
      const night = jobAt('2026-12-11T23:05:00.000Z');
      expect(await night.runIfDue()).toBe(true);
      expect(await jobAt('2026-12-11T23:06:00.000Z').runIfDue()).toBe(false);
      expect(await jobAt('2026-12-12T12:00:00.000Z').runIfDue()).toBe(false);

      // The next Addis day is due again.
      expect(await jobAt('2026-12-12T23:05:00.000Z').runIfDue()).toBe(true);
    });

    it('scans at the first pass after a server that was down at two o’clock', async () => {
      // Nothing ran overnight; the first pass of the morning catches up.
      expect(await jobAt('2026-12-12T06:00:00.000Z').runIfDue()).toBe(true);
    });

    it('is registered as a recurring task', () => {
      expect(jobs.recurringTasks().map((task) => task.key)).toContain('fraud.nightly.lastRun');
    });
  });

  // --- the cleanup job ------------------------------------------------------

  describe('cleanup', () => {
    it('removes expired counters, finished jobs and used codes, and keeps failures', async () => {
      const cleanup = app.get(CleanupJob);
      const old = new Date(Date.now() - 40 * DAY);

      await prisma.rateLimit.create({
        data: { key: 'spec:expired', windowStart: old, count: 1, expiresAt: old },
      });
      await prisma.rateLimit.create({
        data: {
          key: 'spec:live',
          windowStart: new Date(),
          count: 1,
          expiresAt: new Date(Date.now() + HOUR),
        },
      });

      const done = await prisma.job.create({
        data: { type: JobType.AUCTION_OPEN, payload: {}, runAt: old, status: 'DONE' },
      });
      await prisma.$executeRaw`UPDATE "Job" SET "updatedAt" = ${old} WHERE "id" = ${done.id}::uuid`;

      const failed = await prisma.job.create({
        data: { type: JobType.AUCTION_OPEN, payload: {}, runAt: old, status: 'FAILED' },
      });
      await prisma.$executeRaw`UPDATE "Job" SET "updatedAt" = ${old} WHERE "id" = ${failed.id}::uuid`;

      await prisma.otpCode.create({
        data: {
          phone: '+251911000999',
          purpose: 'REGISTER',
          codeHash: 'spent',
          expiresAt: old,
          consumedAt: old,
        },
      });

      const summary = await cleanup.run();
      expect(summary.rateLimits).toBeGreaterThanOrEqual(1);
      expect(summary.doneJobs).toBe(1);
      expect(summary.otpCodes).toBeGreaterThanOrEqual(1);

      expect(await prisma.rateLimit.findUnique({ where: { key: 'spec:expired' } })).toBeNull();
      expect(await prisma.rateLimit.findUnique({ where: { key: 'spec:live' } })).not.toBeNull();
      expect(await prisma.job.findUnique({ where: { id: done.id } })).toBeNull();
      // A failure is the one thing somebody still has to look at.
      expect(await prisma.job.findUnique({ where: { id: failed.id } })).not.toBeNull();
    });

    it('is registered as a recurring task', () => {
      expect(jobs.recurringTasks().map((task) => task.key)).toContain('cleanup.lastRun');
    });
  });
});
