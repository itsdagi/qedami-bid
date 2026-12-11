import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, signUp, type AuthedSession } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { MockProvider } from '../../src/modules/payments/providers/mock.provider';
import { ProviderRegistry } from '../../src/modules/payments/providers/provider-registry.service';
import { createOpenAuction } from '../factories/auctions';
import { createBidder } from '../factories/payments';

const MINUTE = 60 * 1000;

describe('creating a checkout (B5)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let payments: PaymentsService;
  let mock: MockProvider;
  let auction: Auction;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    payments = app.get(PaymentsService);
    mock = app.get(MockProvider);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    mock.clear();
    auction = await createOpenAuction(prisma, { entryFeeSantim: 2_000 });
  });

  async function checkout(amountsSantim: number[], extra: Record<string, unknown> = {}) {
    const user = await createBidder(prisma);
    const created = await payments.createEntryFeePayment({
      user,
      auction,
      amountsSantim,
      ...extra,
    });
    return { user, created };
  }

  it('writes the payment and its pending bids, then the provider checkout', async () => {
    const { user, created } = await checkout([137, 250, 1_005]);

    expect(created.totalSantim).toBe(6_000);
    expect(created.checkoutUrl).toContain('/api/v1/mock-pay/LUB-');
    expect(created.bids.map((bid) => bid.status)).toEqual([
      'PENDING_PAYMENT',
      'PENDING_PAYMENT',
      'PENDING_PAYMENT',
    ]);
    expect(created.bids.map((bid) => bid.amountSantim)).toEqual([137, 250, 1_005]);

    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: created.paymentId },
      include: { bids: true },
    });
    expect(stored.status).toBe('PENDING');
    expect(stored.provider).toBe('MOCK');
    expect(stored.purpose).toBe('ENTRY_FEE');
    expect(stored.txRef).toMatch(/^LUB-[0-9A-F]{32}$/);
    expect(stored.userId).toBe(user.id);
    // Three bids at the auction's entry fee, and not a santim more.
    expect(stored.amountSantim).toBe(6_000);
  });

  it('closes the checkout after the payment window, or at the close, whichever is first', async () => {
    const { created } = await checkout([137]);
    const expiresAt = new Date(created.expiresAt).getTime();

    // The auction closes in an hour, so the fifteen-minute window is what binds.
    expect(expiresAt).toBeGreaterThan(Date.now() + 14 * MINUTE);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 15 * MINUTE);

    const closingSoon = await createOpenAuction(prisma, {
      closesAt: new Date(Date.now() + 4 * MINUTE),
      resultsAt: new Date(Date.now() + 40 * MINUTE),
    });
    const user = await createBidder(prisma);
    const short = await payments.createEntryFeePayment({
      user,
      auction: closingSoon,
      amountsSantim: [137],
    });

    // A checkout must never outlive the auction it belongs to.
    expect(new Date(short.expiresAt).toISOString()).toBe(closingSoon.closesAt.toISOString());
  });

  it('queues the expiry job at the deadline', async () => {
    const { created } = await checkout([137]);

    const job = await prisma.job.findUniqueOrThrow({
      where: { uniqueKey: uniqueKeyFor(JobType.PAYMENT_EXPIRE, created.paymentId) },
    });
    expect(job.type).toBe(JobType.PAYMENT_EXPIRE);
    expect(job.runAt.toISOString()).toBe(created.expiresAt);
    expect(job.payload).toEqual({ paymentId: created.paymentId });
  });

  it('returns the first checkout when the same Idempotency-Key comes back', async () => {
    const user = await createBidder(prisma);
    const key = 'idem-0001';

    const first = await payments.createEntryFeePayment({
      user,
      auction,
      amountsSantim: [137],
      idempotencyKey: key,
    });
    const second = await payments.createEntryFeePayment({
      user,
      auction,
      amountsSantim: [137],
      idempotencyKey: key,
    });

    expect(second.paymentId).toBe(first.paymentId);
    expect(second.checkoutUrl).toBe(first.checkoutUrl);
    expect(await prisma.payment.count({ where: { userId: user.id } })).toBe(1);
    expect(await prisma.bid.count({ where: { userId: user.id } })).toBe(1);
  });

  it('refuses a second live bid on an amount the user already holds', async () => {
    const user = await createBidder(prisma);
    await payments.createEntryFeePayment({ user, auction, amountsSantim: [137] });

    await expect(
      payments.createEntryFeePayment({ user, auction, amountsSantim: [137] }),
    ).rejects.toMatchObject({
      code: 'BID_DUPLICATE_AMOUNT',
      details: { amounts: [137] },
    });

    expect(await prisma.payment.count({ where: { userId: user.id } })).toBe(1);
  });

  it('fails the payment and frees the amounts when the provider cannot be reached', async () => {
    const user = await createBidder(prisma);
    const registry = app.get(ProviderRegistry);
    const chapa = registry.require('CHAPA');

    // Chapa's base URL points nowhere in tests, so creating a checkout throws.
    await expect(
      payments.createEntryFeePayment({ user, auction, amountsSantim: [137], provider: 'CHAPA' }),
    ).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_ERROR' });
    expect(chapa.code).toBe('CHAPA');

    const stored = await prisma.payment.findFirstOrThrow({
      where: { userId: user.id },
      include: { bids: true },
    });
    expect(stored.status).toBe('FAILED');
    expect(stored.failureReason).toBe('PROVIDER_ERROR');
    expect(stored.checkoutUrl).toBeNull();
    // Nothing is owed and nothing is held: the user can bid 137 again straight away.
    expect(stored.bids[0].status).toBe('EXPIRED');
    expect(
      await prisma.job.findUnique({
        where: { uniqueKey: uniqueKeyFor(JobType.PAYMENT_EXPIRE, stored.id) },
      }),
    ).toMatchObject({ status: 'DONE' });

    const user2 = await createBidder(prisma);
    await payments.createEntryFeePayment({ user: user2, auction, amountsSantim: [137] });
  });

  describe('GET /payments/:id', () => {
    let session: AuthedSession;

    // One account for the whole block: registering the same number twice is refused.
    beforeAll(async () => {
      session = await signUp(app, prisma, { phone: '0935004001' });
    });

    it('shows the owner their payment and its bids', async () => {
      const user = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
      const created = await payments.createEntryFeePayment({
        user,
        auction,
        amountsSantim: [1_005, 137],
      });

      const response = await asUser(app, session, 'get', `${API}/payments/${created.paymentId}`)
        .expect(200)
        .expect('Cache-Control', 'no-store');

      expect(response.body).toMatchObject({
        id: created.paymentId,
        status: 'PENDING',
        purpose: 'ENTRY_FEE',
        amountSantim: 4_000,
        provider: 'MOCK',
        paidAt: null,
      });
      // Sorted by amount, as the frontend lists them.
      expect(response.body.bids.map((bid: { amountSantim: number }) => bid.amountSantim)).toEqual([
        137, 1_005,
      ]);
      expect(response.body.checkoutUrl).toContain('/mock-pay/');
    });

    it('tells a stranger nothing at all', async () => {
      const other = await createBidder(prisma);
      const created = await payments.createEntryFeePayment({
        user: other,
        auction,
        amountsSantim: [137],
      });

      // 404, not 403: whose payment this is, is not a stranger's business.
      await asUser(app, session, 'get', `${API}/payments/${created.paymentId}`).expect(404);
    });

    it('needs a session', async () => {
      await request(app.getHttpServer())
        .get(`${API}/payments/00000000-0000-7000-8000-000000000000`)
        .expect(401);
    });
  });

  describe('the mock wallet page', () => {
    it('pays a checkout and sends the browser back to the result page', async () => {
      const { created } = await checkout([137]);
      const txRef = (
        await prisma.payment.findUniqueOrThrow({ where: { id: created.paymentId } })
      ).txRef;

      const page = await request(app.getHttpServer())
        .get(`${API}/mock-pay/${txRef}`)
        .expect(200)
        .expect('Content-Type', /text\/html/);
      expect(page.text).toContain('Mock wallet');
      expect(page.text).toContain('ETB 20.00');

      const paid = await request(app.getHttpServer())
        .post(`${API}/mock-pay/${txRef}/pay`)
        .expect(302);
      expect(paid.headers.location).toContain(`/payment/result?paymentId=${created.paymentId}`);

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: created.paymentId },
        include: { bids: true },
      });
      expect(stored.status).toBe('PAID');
      expect(stored.bids[0].status).toBe('CONFIRMED');
      expect(stored.payerPhone).not.toBeNull();
    });

    it('fails a checkout when the Fail button is used', async () => {
      const { created } = await checkout([137]);
      const txRef = (
        await prisma.payment.findUniqueOrThrow({ where: { id: created.paymentId } })
      ).txRef;

      await request(app.getHttpServer()).post(`${API}/mock-pay/${txRef}/fail`).expect(302);

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: created.paymentId },
        include: { bids: true },
      });
      expect(stored.status).toBe('FAILED');
      expect(stored.bids[0].status).toBe('EXPIRED');
    });

    it('404s a reference it does not know', async () => {
      await request(app.getHttpServer()).get(`${API}/mock-pay/LUB-NOTHING`).expect(404);
    });
  });
});
