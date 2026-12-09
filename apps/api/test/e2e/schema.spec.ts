import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createTestApp, closeApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';

/**
 * The migration carries hand-written SQL that Prisma cannot express. These are the
 * rules the whole game leans on, so they are checked both by name and by behaviour.
 */
describe('database constraints (B1)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await closeApp(app);
  });

  it('has the partial unique index on live bids', async () => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef::text AS indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = 'bid_user_amount_live'
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toContain('UNIQUE');
    expect(rows[0].indexdef).toMatch(/WHERE .*PENDING_PAYMENT/);
    expect(rows[0].indexdef).toContain('CONFIRMED');
  });

  it.each([
    ['Auction', 'auction_bid_range'],
    ['Auction', 'auction_times'],
    ['Bid', 'bid_amount_positive'],
    ['Payment', 'payment_amount_positive'],
  ])('has the %s check constraint %s', async (table, constraint) => {
    const rows = await prisma.$queryRaw<{ conname: string }[]>`
      SELECT conname::text AS conname FROM pg_constraint
      WHERE conname = ${constraint} AND conrelid = ${`"${table}"`}::regclass
    `;
    expect(rows).toHaveLength(1);
  });

  it('has the append-only trigger on AuditLog', async () => {
    const rows = await prisma.$queryRaw<{ tgname: string }[]>`
      SELECT tgname::text AS tgname FROM pg_trigger
      WHERE tgname = 'audit_log_no_change' AND NOT tgisinternal
    `;
    expect(rows).toHaveLength(1);
  });

  it('refuses an auction whose results come before its close', async () => {
    const start = new Date();
    await expect(
      prisma.auction.create({
        data: {
          slug: `bad-times-${randomUUID()}`,
          titleAm: 'ሀ',
          titleEn: 'Bad times',
          descriptionAm: 'ሀ',
          descriptionEn: 'Bad times',
          images: [],
          retailValueSantim: 100,
          maxBidSantim: 1000,
          entryFeeSantim: 10000,
          startsAt: start,
          closesAt: new Date(start.getTime() + 3600_000),
          resultsAt: new Date(start.getTime() + 1800_000), // before closesAt
          createdById: randomUUID(),
        },
      }),
    ).rejects.toThrow();
  });

  it('refuses an auction whose max bid is below its min bid', async () => {
    const start = new Date();
    await expect(
      prisma.auction.create({
        data: {
          slug: `bad-range-${randomUUID()}`,
          titleAm: 'ሀ',
          titleEn: 'Bad range',
          descriptionAm: 'ሀ',
          descriptionEn: 'Bad range',
          images: [],
          retailValueSantim: 100,
          minBidSantim: 500,
          maxBidSantim: 100,
          entryFeeSantim: 10000,
          startsAt: start,
          closesAt: new Date(start.getTime() + 3600_000),
          resultsAt: new Date(start.getTime() + 7200_000),
          createdById: randomUUID(),
        },
      }),
    ).rejects.toThrow();
  });

  it('lets a user hold an amount only once per auction while the bid is live', async () => {
    const { auctionId, userId, paymentId } = await seedBidContext(prisma);

    await prisma.bid.create({
      data: { auctionId, userId, paymentId, amountSantim: 137, status: 'PENDING_PAYMENT' },
    });

    // Same user, same amount, still live: rejected by bid_user_amount_live.
    await expect(
      prisma.bid.create({
        data: { auctionId, userId, paymentId, amountSantim: 137, status: 'CONFIRMED' },
      }),
    ).rejects.toThrow();

    // Another amount is fine.
    await expect(
      prisma.bid.create({
        data: { auctionId, userId, paymentId, amountSantim: 138, status: 'PENDING_PAYMENT' },
      }),
    ).resolves.toBeDefined();
  });

  it('frees the amount again once the earlier bid is no longer live', async () => {
    const { auctionId, userId, paymentId } = await seedBidContext(prisma);

    const first = await prisma.bid.create({
      data: { auctionId, userId, paymentId, amountSantim: 250, status: 'PENDING_PAYMENT' },
    });
    await prisma.bid.update({ where: { id: first.id }, data: { status: 'EXPIRED' } });

    await expect(
      prisma.bid.create({
        data: { auctionId, userId, paymentId, amountSantim: 250, status: 'PENDING_PAYMENT' },
      }),
    ).resolves.toBeDefined();
  });

  it('lets two different users hold the same amount', async () => {
    const context = await seedBidContext(prisma);
    const other = await seedBidContext(prisma, context.auctionId);

    await prisma.bid.create({
      data: {
        auctionId: context.auctionId,
        userId: context.userId,
        paymentId: context.paymentId,
        amountSantim: 500,
        status: 'CONFIRMED',
      },
    });

    await expect(
      prisma.bid.create({
        data: {
          auctionId: context.auctionId,
          userId: other.userId,
          paymentId: other.paymentId,
          amountSantim: 500,
          status: 'CONFIRMED',
        },
      }),
    ).resolves.toBeDefined();
  });

  it('refuses a bid amount below one santim', async () => {
    const { auctionId, userId, paymentId } = await seedBidContext(prisma);
    await expect(
      prisma.bid.create({ data: { auctionId, userId, paymentId, amountSantim: 0 } }),
    ).rejects.toThrow();
  });

  it('never lets the audit log be changed or deleted', async () => {
    const entry = await prisma.auditLog.create({
      data: {
        action: 'TEST_WRITE',
        entityType: 'Test',
        entityId: randomUUID(),
        after: { note: 'original' },
      },
    });

    await expect(
      prisma.auditLog.update({ where: { id: entry.id }, data: { action: 'TAMPERED' } }),
    ).rejects.toThrow(/append-only/);

    await expect(prisma.auditLog.delete({ where: { id: entry.id } })).rejects.toThrow(
      /append-only/,
    );

    const stored = await prisma.auditLog.findUnique({ where: { id: entry.id } });
    expect(stored?.action).toBe('TEST_WRITE');
  });
});

/** Minimal rows needed before a Bid can exist. */
async function seedBidContext(
  prisma: PrismaService,
  existingAuctionId?: string,
): Promise<{ auctionId: string; userId: string; paymentId: string }> {
  const now = new Date();
  const suffix = randomUUID().slice(0, 8);

  const user = await prisma.user.create({
    data: {
      phone: `+2519${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      fullName: `Test ${suffix}`,
      passwordHash: 'x',
      dateOfBirth: new Date('1995-01-01'),
      termsVersion: '2026-12-01',
      termsAcceptedAt: now,
    },
  });

  const auctionId =
    existingAuctionId ??
    (
      await prisma.auction.create({
        data: {
          slug: `auction-${suffix}`,
          titleAm: 'ሀ',
          titleEn: 'Test auction',
          descriptionAm: 'ሀ',
          descriptionEn: 'Test auction',
          images: ['a.jpg'],
          retailValueSantim: 100_000,
          minBidSantim: 1,
          maxBidSantim: 100_000,
          bidStepSantim: 1,
          entryFeeSantim: 10_000,
          startsAt: now,
          closesAt: new Date(now.getTime() + 3600_000),
          resultsAt: new Date(now.getTime() + 7200_000),
          status: 'OPEN',
          createdById: user.id,
        },
      })
    ).id;

  const payment = await prisma.payment.create({
    data: {
      userId: user.id,
      purpose: 'ENTRY_FEE',
      provider: 'MOCK',
      amountSantim: 10_000,
      txRef: `LUB-${suffix}-${Date.now()}`,
      expiresAt: new Date(now.getTime() + 900_000),
    },
  });

  return { auctionId, userId: user.id, paymentId: payment.id };
}
