import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobRunner, JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { AuditAction } from '../../src/modules/audit';
import { AuctionsService } from '../../src/modules/auctions';
import {
  PaymentEventSource,
  PaymentVerificationService,
} from '../../src/modules/payments/payment-verification.service';
import {
  PaymentsService,
  RECONCILE_KEY,
} from '../../src/modules/payments/payments.service';
import { MockProvider } from '../../src/modules/payments/providers/mock.provider';
import { createOpenAuction } from '../factories/auctions';
import { createBidder, createPendingPayment } from '../factories/payments';

const MINUTE = 60 * 1000;

describe('payment jobs: expiry, reconciliation and refunds (B5)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let payments: PaymentsService;
  let runner: JobRunner;
  let mock: MockProvider;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    payments = app.get(PaymentsService);
    runner = app.get(JobRunner);
    mock = app.get(MockProvider);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    // This spec counts jobs, payments and cron passes, so it starts from a clean slate.
    await prisma.job.deleteMany({});
    await prisma.systemState.deleteMany({});
    await prisma.paymentEvent.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.auctionAmount.deleteMany({});
    await prisma.auctionStats.deleteMany({});
    mock.clear();
  });

  async function waitingPayment(options: { createdAt?: Date; expiresAt?: Date } = {}) {
    const auction = await createOpenAuction(prisma);
    const user = await createBidder(prisma);
    const payment = await createPendingPayment(prisma, {
      userId: user.id,
      auctionId: auction.id,
      amountsSantim: [137],
      ...options,
    });
    return { auction, user, payment };
  }

  describe('payment.expire', () => {
    it('expires an unpaid checkout and frees the amount again', async () => {
      const { payment } = await waitingPayment({ expiresAt: new Date(Date.now() - MINUTE) });

      expect(await payments.expire(payment.id)).toEqual({ expired: true, status: 'EXPIRED' });

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: { bids: true },
      });
      expect(stored.status).toBe('EXPIRED');
      expect(stored.bids[0].status).toBe('EXPIRED');
      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: payment.id, action: AuditAction.PAYMENT_EXPIRED },
      });
    });

    it('confirms the bids instead when the provider says it was paid after all', async () => {
      const { auction, payment } = await waitingPayment({
        expiresAt: new Date(Date.now() - MINUTE),
      });
      // The wallet took the money in the last seconds before the deadline.
      mock.markPaid(payment.txRef, {
        amountSantim: payment.amountSantim,
        paidAt: new Date(Date.now() - 2 * MINUTE),
      });

      expect(await payments.expire(payment.id)).toEqual({ expired: false, status: 'PAID' });

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: { bids: true },
      });
      expect(stored.status).toBe('PAID');
      expect(stored.bids[0].status).toBe('CONFIRMED');

      const stats = await prisma.auctionStats.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stats.totalConfirmedBids).toBe(1);
    });

    it('is run by the cron pass when the job falls due', async () => {
      const { payment } = await waitingPayment({ expiresAt: new Date(Date.now() - MINUTE) });
      const job = await prisma.job.create({
        data: {
          type: JobType.PAYMENT_EXPIRE,
          payload: { paymentId: payment.id },
          runAt: new Date(Date.now() - 1000),
          uniqueKey: uniqueKeyFor(JobType.PAYMENT_EXPIRE, payment.id),
        },
      });

      const summary = await runner.runOnce();
      expect(summary.jobsFailed).toBe(0);

      expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('DONE');
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
        'EXPIRED',
      );
    });

    it('leaves a payment that was already settled alone', async () => {
      const { payment } = await waitingPayment();
      await prisma.payment.update({ where: { id: payment.id }, data: { status: 'PAID' } });

      expect(await payments.expire(payment.id)).toEqual({ expired: false, status: 'PAID' });
    });
  });

  describe('reconciliation', () => {
    it('confirms a paid payment whose webhook never arrived', async () => {
      const { payment } = await waitingPayment({ createdAt: new Date(Date.now() - 3 * MINUTE) });
      mock.markPaid(payment.txRef, {
        amountSantim: payment.amountSantim,
        paidAt: new Date(Date.now() - 2 * MINUTE),
      });

      // No webhook, no return visit: the five-minute sweep is the only thing that runs.
      const summary = await runner.runOnce();
      expect(summary.recurringRan).toContain(RECONCILE_KEY);

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: { bids: true },
      });
      expect(stored.status).toBe('PAID');
      expect(stored.bids[0].status).toBe('CONFIRMED');
    });

    it('ignores a payment that is only seconds old', async () => {
      const { payment } = await waitingPayment();
      mock.markPaid(payment.txRef, {
        amountSantim: payment.amountSantim,
        paidAt: new Date(),
      });

      expect(await payments.reconcile()).toEqual({ checked: 0, settled: 0 });
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
        'PENDING',
      );
    });

    it('runs at most once every five minutes', async () => {
      await waitingPayment({ createdAt: new Date(Date.now() - 3 * MINUTE) });

      expect((await runner.runOnce()).recurringRan).toContain(RECONCILE_KEY);
      expect((await runner.runOnce()).recurringRan).not.toContain(RECONCILE_KEY);
    });

    it('carries on past a payment whose provider cannot be reached', async () => {
      const auction = await createOpenAuction(prisma);
      const user = await createBidder(prisma);
      // Chapa's base URL points nowhere in tests, so verifying this one throws.
      await createPendingPayment(prisma, {
        userId: user.id,
        auctionId: auction.id,
        provider: 'CHAPA',
        amountsSantim: [500],
        createdAt: new Date(Date.now() - 3 * MINUTE),
      });
      const good = await createPendingPayment(prisma, {
        userId: user.id,
        auctionId: auction.id,
        amountsSantim: [137],
        createdAt: new Date(Date.now() - 3 * MINUTE),
      });
      mock.markPaid(good.txRef, { amountSantim: good.amountSantim, paidAt: new Date() });

      expect(await payments.reconcile()).toEqual({ checked: 2, settled: 1 });
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: good.id } })).status).toBe(
        'PAID',
      );
    });
  });

  describe('payment.refund', () => {
    it('refunds through a provider that has a refund API', async () => {
      const { auction, payment } = await waitingPayment();
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'PAID', paidAt: new Date() },
      });
      await prisma.bid.updateMany({
        where: { paymentId: payment.id },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
      });
      await prisma.auctionAmount.create({
        data: { auctionId: auction.id, amountSantim: 137, confirmedCount: 1 },
      });
      await prisma.auctionStats.create({
        data: { auctionId: auction.id, totalConfirmedBids: 1, participantCount: 1 },
      });

      const result = await payments.refund(payment.id, 'AUCTION_CANCELLED');
      expect(result.status).toBe('REFUNDED');
      expect(result.refundRef).toMatch(/^mock-refund-/);

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: { bids: true },
      });
      expect(stored.status).toBe('REFUNDED');
      expect(stored.bids[0].status).toBe('REFUNDED');

      // A bid that stops being confirmed gives its counter back, so B8's totals still
      // match the bids themselves.
      const amount = await prisma.auctionAmount.findUniqueOrThrow({
        where: { auctionId_amountSantim: { auctionId: auction.id, amountSantim: 137 } },
      });
      expect(amount.confirmedCount).toBe(0);
      const stats = await prisma.auctionStats.findUniqueOrThrow({
        where: { auctionId: auction.id },
      });
      expect(stats.totalConfirmedBids).toBe(0);
      expect(stats.participantCount).toBe(0);

      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: payment.id, action: AuditAction.PAYMENT_REFUNDED },
      });
    });

    it('waits in REFUND_PENDING when the provider has no refund API', async () => {
      const { payment } = await waitingPayment();
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'PAID', provider: 'CHAPA', paidAt: new Date() },
      });

      // Chapa has no refund endpoint, so this one goes to the admin refunds queue.
      expect(await payments.refund(payment.id, 'AUCTION_CANCELLED')).toEqual({
        status: 'REFUND_PENDING',
      });

      const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(stored.status).toBe('REFUND_PENDING');
      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { entityId: payment.id, action: AuditAction.PAYMENT_REFUND_PENDING },
      });
      expect(entry.after).toMatchObject({ manual: true });
    });

    it('refunds a payment once however often the job runs', async () => {
      const { payment } = await waitingPayment();
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'PAID', paidAt: new Date() },
      });

      const first = await payments.refund(payment.id, 'AUCTION_CANCELLED');
      const second = await payments.refund(payment.id, 'AUCTION_CANCELLED');

      expect(first.status).toBe('REFUNDED');
      expect(second).toEqual({ status: 'REFUNDED' });
      expect(
        await prisma.auditLog.count({
          where: { entityId: payment.id, action: AuditAction.PAYMENT_REFUNDED },
        }),
      ).toBe(1);
    });

    it('does nothing for a payment that never took money', async () => {
      const { payment } = await waitingPayment();
      expect(await payments.refund(payment.id, 'AUCTION_CANCELLED')).toEqual({
        status: 'PENDING',
      });
    });

    it('pays back every paid entry fee when an admin cancels an open auction', async () => {
      const { auction, payment } = await waitingPayment();
      mock.markPaid(payment.txRef, { amountSantim: payment.amountSantim, paidAt: new Date() });
      await app
        .get(PaymentVerificationService)
        .verifyAndApply(payment, PaymentEventSource.WEBHOOK);

      // B4 queues one refund job per paid entry fee; B5 is what runs them.
      const cancelled = await app.get(AuctionsService).cancel(
        auction.id,
        { reason: 'The prize is no longer available to send' },
        { actorId: null as unknown as string },
      );
      expect(cancelled.refundsQueued).toBe(1);

      const summary = await runner.runOnce();
      expect(summary.jobsFailed).toBe(0);

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: { bids: true },
      });
      expect(stored.status).toBe('REFUNDED');
      expect(stored.bids[0].status).toBe('REFUNDED');
    });

    it('is run by the cron pass, so a cancelled auction pays everyone back', async () => {
      const { payment } = await waitingPayment();
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'PAID', paidAt: new Date() },
      });
      await prisma.job.create({
        data: {
          type: JobType.PAYMENT_REFUND,
          payload: { paymentId: payment.id, reason: 'AUCTION_CANCELLED' },
          runAt: new Date(Date.now() - 1000),
          uniqueKey: uniqueKeyFor(JobType.PAYMENT_REFUND, payment.id),
        },
      });

      const summary = await runner.runOnce();
      expect(summary.jobsFailed).toBe(0);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
        'REFUNDED',
      );
    });
  });
});
