import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { AuditAction } from '../../src/modules/audit';
import { createAuctionRow, createOpenAuction, createPaidBid } from '../factories/auctions';
import {
  API,
  asUser,
  clearRateLimits,
  signUp,
  signUpAdmin,
  type AuthedSession,
} from '../utils/auth';

const REASON = 'The supplier could not deliver the item';

describe('cancelling an auction (B4)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let admin: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await prisma.truncateAllTables();
    admin = await signUpAdmin(app, prisma, '0943000001');
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await clearRateLimits(prisma);
    // Each test counts the jobs it caused, so start from an empty queue.
    await prisma.job.deleteMany({});
  });

  function cancel(id: string, reason: string = REASON) {
    return asUser(app, admin, 'post', `${API}/admin/auctions/${id}/cancel`, { reason });
  }

  it('queues a refund for every paid entry fee in an open auction', async () => {
    const auction = await createOpenAuction(prisma);
    const first = await signUp(app, prisma, { phone: '0943100001' });
    const second = await signUp(app, prisma, { phone: '0943100002' });

    const paid = [
      await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: first.userId,
        amountSantim: 137,
      }),
      await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: first.userId,
        amountSantim: 215,
      }),
      await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: second.userId,
        amountSantim: 309,
      }),
    ];

    const response = await cancel(auction.id).expect(200);

    expect(response.body).toMatchObject({
      status: 'CANCELLED',
      cancelReason: REASON,
      refundsQueued: 3,
    });

    for (const { payment } of paid) {
      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.PAYMENT_REFUND, payment.id) },
      });
      expect(job.status).toBe('PENDING');
      expect(job.payload).toMatchObject({
        paymentId: payment.id,
        amountSantim: payment.amountSantim,
        reason: 'AUCTION_CANCELLED',
        auctionId: auction.id,
      });
    }
  });

  it('refunds nothing that was not actually paid', async () => {
    const auction = await createOpenAuction(prisma);
    const user = await signUp(app, prisma, { phone: '0943100003' });
    const { payment } = await createPaidBid(prisma, {
      auctionId: auction.id,
      userId: user.userId,
    });
    await prisma.payment.update({ where: { id: payment.id }, data: { status: 'EXPIRED' } });

    const response = await cancel(auction.id).expect(200);

    expect(response.body.refundsQueued).toBe(0);
    expect(await prisma.job.count({ where: { type: JobType.PAYMENT_REFUND } })).toBe(0);
  });

  it('leaves another auction’s payments alone', async () => {
    const cancelled = await createOpenAuction(prisma);
    const untouched = await createOpenAuction(prisma);
    const user = await signUp(app, prisma, { phone: '0943100004' });

    const mine = await createPaidBid(prisma, { auctionId: cancelled.id, userId: user.userId });
    const theirs = await createPaidBid(prisma, { auctionId: untouched.id, userId: user.userId });

    const response = await cancel(cancelled.id).expect(200);

    expect(response.body.refundsQueued).toBe(1);
    expect(
      await prisma.job.findUnique({
        where: { uniqueKey: uniqueKeyFor(JobType.PAYMENT_REFUND, mine.payment.id) },
      }),
    ).not.toBeNull();
    expect(
      await prisma.job.findUnique({
        where: { uniqueKey: uniqueKeyFor(JobType.PAYMENT_REFUND, theirs.payment.id) },
      }),
    ).toBeNull();
  });

  it('queues no refunds for an auction that never opened', async () => {
    const auction = await createAuctionRow(prisma, { status: 'SCHEDULED' });

    const response = await cancel(auction.id).expect(200);

    expect(response.body.refundsQueued).toBe(0);
  });

  it('stops the lifecycle jobs', async () => {
    const auction = await createAuctionRow(prisma, { status: 'SCHEDULED' });
    for (const type of [JobType.AUCTION_OPEN, JobType.AUCTION_CLOSE, JobType.AUCTION_RESULT]) {
      await prisma.job.create({
        data: {
          type,
          payload: { auctionId: auction.id },
          runAt: auction.startsAt,
          uniqueKey: uniqueKeyFor(type, auction.id),
        },
      });
    }

    await cancel(auction.id).expect(200);

    for (const type of [JobType.AUCTION_OPEN, JobType.AUCTION_CLOSE, JobType.AUCTION_RESULT]) {
      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(type, auction.id) },
      });
      expect(job.status).toBe('DONE');
      expect(job.lastError).toBe('cancelled');
    }
  });

  it('records the reason in the audit log', async () => {
    const auction = await createAuctionRow(prisma, { status: 'DRAFT' });

    await cancel(auction.id).expect(200);

    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: auction.id, action: AuditAction.AUCTION_CANCELLED },
    });
    expect(entry.actorId).toBe(admin.userId);
    expect(entry.before).toEqual({ status: 'DRAFT' });
    expect(entry.after).toMatchObject({ status: 'CANCELLED', reason: REASON });
  });

  it('needs a reason worth reading', async () => {
    const auction = await createAuctionRow(prisma, { status: 'DRAFT' });

    const response = await cancel(auction.id, 'nope').expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
    expect(stored.status).toBe('DRAFT');
  });

  it.each(['CLOSED', 'RESULTED', 'COMPLETED', 'CANCELLED'] as const)(
    'refuses to cancel an auction that is already %s',
    async (status) => {
      const auction = await createAuctionRow(prisma, { status });

      const response = await cancel(auction.id).expect(409);

      expect(response.body.error.code).toBe('AUCTION_NOT_OPEN');
      expect(response.body.error.details.cancellableFrom).toEqual(['DRAFT', 'SCHEDULED', 'OPEN']);
    },
  );

  it('cannot be run twice, so nobody is refunded twice', async () => {
    const auction = await createOpenAuction(prisma);
    const user = await signUp(app, prisma, { phone: '0943100005' });
    await createPaidBid(prisma, { auctionId: auction.id, userId: user.userId });

    await cancel(auction.id).expect(200);
    await cancel(auction.id).expect(409);

    expect(await prisma.job.count({ where: { type: JobType.PAYMENT_REFUND } })).toBe(1);
  });

  it('refuses an ordinary user', async () => {
    const auction = await createAuctionRow(prisma, { status: 'DRAFT' });
    const user = await signUp(app, prisma, { phone: '0943100006' });

    await asUser(app, user, 'post', `${API}/admin/auctions/${auction.id}/cancel`, {
      reason: REASON,
    }).expect(403);

    const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
    expect(stored.status).toBe('DRAFT');
  });
});
