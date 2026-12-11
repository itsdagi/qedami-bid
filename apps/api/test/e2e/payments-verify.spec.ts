import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { DomainEvent, DomainEvents } from '../../src/common/domain-events';
import { AuditAction } from '../../src/modules/audit';
import { JobType, uniqueKeyFor } from '../../src/modules/jobs';
import {
  FailureReason,
  PaymentVerificationService,
} from '../../src/modules/payments/payment-verification.service';
import { createAuctionRow, createOpenAuction } from '../factories/auctions';
import { createBidder, createPendingPayment } from '../factories/payments';

const MINUTE = 60 * 1000;

describe('applyVerifiedStatus (B5)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let verification: PaymentVerificationService;
  let events: DomainEvents;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    verification = app.get(PaymentVerificationService);
    events = app.get(DomainEvents);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    events.clear();
  });

  async function bidOn(
    auctionId: string,
    options: { amountsSantim?: number[]; status?: 'PENDING' | 'EXPIRED' } = {},
  ) {
    const user = await createBidder(prisma);
    const payment = await createPendingPayment(prisma, {
      userId: user.id,
      auctionId,
      amountsSantim: options.amountsSantim,
      status: options.status ?? 'PENDING',
    });
    return { user, payment };
  }

  it('confirms the bids when the money arrived before the close', async () => {
    const auction = await createOpenAuction(prisma);
    const { payment } = await bidOn(auction.id, { amountsSantim: [137] });
    const paidAt = new Date(Date.now() - MINUTE);

    const outcome = await verification.applyVerifiedStatus(payment.id, {
      status: 'PAID',
      amountSantim: payment.amountSantim,
      providerTxId: 'provider-1',
      payerPhone: '+251911223344',
      paidAt,
    });

    expect(outcome).toMatchObject({ changed: true, status: 'PAID', bidsConfirmed: 1, late: false });

    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { bids: true },
    });
    expect(stored.paidAt?.toISOString()).toBe(paidAt.toISOString());
    expect(stored.providerTxId).toBe('provider-1');
    expect(stored.payerPhone).toBe('+251911223344');
    // The bid counts from the moment the money arrived, not from when we heard about it.
    expect(stored.bids[0].confirmedAt?.toISOString()).toBe(paidAt.toISOString());
  });

  it('marks the payment FAILED and leaves the bids unconfirmed on an amount mismatch', async () => {
    const auction = await createOpenAuction(prisma);
    const { payment } = await bidOn(auction.id);

    const outcome = await verification.applyVerifiedStatus(payment.id, {
      status: 'PAID',
      amountSantim: payment.amountSantim - 1,
      paidAt: new Date(),
    });

    expect(outcome).toMatchObject({
      changed: true,
      status: 'FAILED',
      bidsConfirmed: 0,
      failureReason: FailureReason.AMOUNT_MISMATCH,
    });

    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { bids: true },
    });
    expect(stored.status).toBe('FAILED');
    expect(stored.failureReason).toBe('AMOUNT_MISMATCH');
    expect(stored.paidAt).toBeNull();
    expect(stored.bids.every((bid) => bid.status === 'EXPIRED')).toBe(true);
    expect(await prisma.auctionAmount.count({ where: { auctionId: auction.id } })).toBe(0);

    // Staff need to know: the provider says it took money we did not ask for.
    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: payment.id, action: AuditAction.PAYMENT_AMOUNT_MISMATCH },
    });
    expect(entry.after).toMatchObject({
      expectedSantim: payment.amountSantim,
      reportedSantim: payment.amountSantim - 1,
    });
  });

  it('makes the bids LATE and queues a refund when the money lands after the close', async () => {
    const closesAt = new Date(Date.now() - 5 * MINUTE);
    const auction = await createAuctionRow(prisma, {
      status: 'CLOSED',
      startsAt: new Date(closesAt.getTime() - 60 * MINUTE),
      closesAt,
      resultsAt: new Date(closesAt.getTime() + 30 * MINUTE),
    });
    const { payment } = await bidOn(auction.id);

    let late = 0;
    events.on(DomainEvent.BIDS_LATE, () => {
      late += 1;
    });

    // One second past the close is past the close.
    const outcome = await verification.applyVerifiedStatus(payment.id, {
      status: 'PAID',
      amountSantim: payment.amountSantim,
      paidAt: new Date(closesAt.getTime() + 1000),
    });

    expect(outcome).toMatchObject({ changed: true, status: 'REFUND_PENDING', bidsLate: 1 });
    expect(late).toBe(1);

    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { bids: true },
    });
    expect(stored.status).toBe('REFUND_PENDING');
    expect(stored.paidAt).not.toBeNull();
    expect(stored.bids[0].status).toBe('LATE');
    expect(stored.bids[0].confirmedAt).toBeNull();
    // A late bid never counted, so the live counters must not have moved.
    expect(await prisma.auctionAmount.count({ where: { auctionId: auction.id } })).toBe(0);

    const job = await prisma.job.findUniqueOrThrow({
      where: { uniqueKey: uniqueKeyFor(JobType.PAYMENT_REFUND, payment.id) },
    });
    expect(job.status).toBe('PENDING');
    expect(job.payload).toEqual({ paymentId: payment.id, reason: 'PAID_AFTER_CLOSE' });
  });

  it('refunds rather than confirms when the auction was cancelled', async () => {
    const auction = await createOpenAuction(prisma, { status: 'CANCELLED' });
    const { payment } = await bidOn(auction.id);

    const outcome = await verification.applyVerifiedStatus(payment.id, {
      status: 'PAID',
      amountSantim: payment.amountSantim,
      paidAt: new Date(),
    });

    expect(outcome).toMatchObject({ status: 'REFUND_PENDING', bidsLate: 1 });
  });

  it('settles an expired payment the provider later reports paid, as late', async () => {
    const auction = await createOpenAuction(prisma);
    const { payment } = await bidOn(auction.id, { status: 'EXPIRED' });
    await prisma.bid.updateMany({ where: { paymentId: payment.id }, data: { status: 'EXPIRED' } });

    const outcome = await verification.applyVerifiedStatus(payment.id, {
      status: 'PAID',
      amountSantim: payment.amountSantim,
      paidAt: new Date(),
    });

    // The money is real, so it goes back; the bids stay expired because they were.
    expect(outcome).toMatchObject({ changed: true, status: 'REFUND_PENDING' });
    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { bids: true },
    });
    expect(stored.status).toBe('REFUND_PENDING');
    expect(stored.bids[0].status).toBe('EXPIRED');
  });

  it('leaves a payment that is already PAID exactly as it is', async () => {
    const auction = await createOpenAuction(prisma);
    const { payment } = await bidOn(auction.id);
    const paidAt = new Date(Date.now() - 2 * MINUTE);

    await verification.applyVerifiedStatus(payment.id, {
      status: 'PAID',
      amountSantim: payment.amountSantim,
      paidAt,
    });

    const outcome = await verification.applyVerifiedStatus(payment.id, {
      status: 'PAID',
      amountSantim: payment.amountSantim,
      paidAt: new Date(),
    });

    expect(outcome.changed).toBe(false);
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(stored.paidAt?.toISOString()).toBe(paidAt.toISOString());
  });

  it('expires the bids when the provider says the payment failed', async () => {
    const auction = await createOpenAuction(prisma);
    const { payment } = await bidOn(auction.id);

    const outcome = await verification.applyVerifiedStatus(payment.id, { status: 'FAILED' });

    expect(outcome).toMatchObject({
      status: 'FAILED',
      failureReason: FailureReason.PROVIDER_FAILED,
    });
    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { bids: true },
    });
    expect(stored.bids[0].status).toBe('EXPIRED');
  });

  it('counts two bidders on the same amount, and two bids from one bidder, exactly', async () => {
    const auction = await createOpenAuction(prisma);
    const first = await bidOn(auction.id, { amountsSantim: [137, 250] });
    const second = await bidOn(auction.id, { amountsSantim: [137] });

    for (const { payment } of [first, second]) {
      await verification.applyVerifiedStatus(payment.id, {
        status: 'PAID',
        amountSantim: payment.amountSantim,
        paidAt: new Date(),
      });
    }

    const amounts = await prisma.auctionAmount.findMany({
      where: { auctionId: auction.id },
      orderBy: { amountSantim: 'asc' },
    });
    expect(amounts.map((row) => [row.amountSantim, row.confirmedCount])).toEqual([
      [137, 2],
      [250, 1],
    ]);

    const stats = await prisma.auctionStats.findUniqueOrThrow({
      where: { auctionId: auction.id },
    });
    expect(stats.totalConfirmedBids).toBe(3);
    expect(stats.participantCount).toBe(2);
  });

  it('confirms once when two workers verify the same payment at the same time', async () => {
    const auction = await createOpenAuction(prisma);
    const { payment } = await bidOn(auction.id, { amountsSantim: [137] });
    const verified = {
      status: 'PAID' as const,
      amountSantim: payment.amountSantim,
      paidAt: new Date(),
    };

    let notifications = 0;
    events.on(DomainEvent.BIDS_CONFIRMED, () => {
      notifications += 1;
    });

    const outcomes = await Promise.all([
      verification.applyVerifiedStatus(payment.id, verified),
      verification.applyVerifiedStatus(payment.id, verified),
    ]);

    expect(outcomes.filter((outcome) => outcome.changed)).toHaveLength(1);
    expect(notifications).toBe(1);

    const amount = await prisma.auctionAmount.findUniqueOrThrow({
      where: { auctionId_amountSantim: { auctionId: auction.id, amountSantim: 137 } },
    });
    expect(amount.confirmedCount).toBe(1);
  });
});
