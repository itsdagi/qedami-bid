import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { DomainEvent, DomainEvents } from '../../src/common/domain-events';
import { MockProvider } from '../../src/modules/payments/providers/mock.provider';
import { createOpenAuction } from '../factories/auctions';
import { chapaCallback, createBidder, createPendingPayment } from '../factories/payments';

describe('payment webhooks (B5)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let mock: MockProvider;
  let events: DomainEvents;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    mock = app.get(MockProvider);
    events = app.get(DomainEvents);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    mock.clear();
    events.clear();
  });

  /** An open auction, a bidder, and a payment waiting for the wallet to answer. */
  async function pendingBid(options: { amountsSantim?: number[] } = {}) {
    const auction = await createOpenAuction(prisma, { entryFeeSantim: 2_000 });
    const user = await createBidder(prisma);
    const payment = await createPendingPayment(prisma, {
      userId: user.id,
      auctionId: auction.id,
      amountsSantim: options.amountsSantim ?? [137],
    });
    return { auction, user, payment };
  }

  function postWebhook(provider: string, body: string, headers: Record<string, string> = {}) {
    const test = request(app.getHttpServer())
      .post(`${API}/payments/webhooks/${provider}`)
      .set('Content-Type', 'application/json');
    for (const [name, value] of Object.entries(headers)) test.set(name, value);
    return test.send(body);
  }

  it('confirms the bids once however many times the same webhook arrives', async () => {
    const { payment, auction } = await pendingBid({ amountsSantim: [137, 250] });
    mock.markPaid(payment.txRef, { amountSantim: payment.amountSantim, paidAt: new Date() });

    let notifications = 0;
    events.on(DomainEvent.BIDS_CONFIRMED, () => {
      notifications += 1;
    });

    const body = JSON.stringify({ tx_ref: payment.txRef, status: 'success' });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await postWebhook('mock', body).expect(200);
    }

    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { bids: true },
    });
    expect(stored.status).toBe('PAID');
    expect(stored.bids.map((bid) => bid.status)).toEqual(['CONFIRMED', 'CONFIRMED']);

    // One transition, so one notification, even though three callbacks arrived.
    expect(notifications).toBe(1);

    // And the counters B8 serves counted each bid exactly once.
    const amounts = await prisma.auctionAmount.findMany({
      where: { auctionId: auction.id },
      orderBy: { amountSantim: 'asc' },
    });
    expect(amounts).toEqual([
      { auctionId: auction.id, amountSantim: 137, confirmedCount: 1 },
      { auctionId: auction.id, amountSantim: 250, confirmedCount: 1 },
    ]);

    const stats = await prisma.auctionStats.findUniqueOrThrow({
      where: { auctionId: auction.id },
    });
    expect(stats.totalConfirmedBids).toBe(2);
    expect(stats.participantCount).toBe(1);

    // Every callback and every verify answer is filed, even the ones that changed nothing.
    const filed = await prisma.paymentEvent.groupBy({
      by: ['source'],
      where: { paymentId: payment.id },
      _count: { _all: true },
    });
    expect(Object.fromEntries(filed.map((row) => [row.source, row._count._all]))).toEqual({
      WEBHOOK: 3,
      VERIFY: 3,
    });
  });

  it('refuses a callback whose signature does not match the body', async () => {
    const auction = await createOpenAuction(prisma);
    const user = await createBidder(prisma);
    const payment = await createPendingPayment(prisma, {
      userId: user.id,
      auctionId: auction.id,
      provider: 'CHAPA',
    });

    const { raw } = chapaCallback(payment.txRef);
    const response = await postWebhook('chapa', raw, {
      'Chapa-Signature': 'f'.repeat(64),
    }).expect(401);
    expect(response.body.error.code).toBe('UNAUTHENTICATED');

    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { bids: true },
    });
    expect(stored.status).toBe('PENDING');
    expect(stored.bids[0].status).toBe('PENDING_PAYMENT');
    // Nothing was written: an unsigned callback is not evidence of anything.
    expect(await prisma.paymentEvent.count({ where: { paymentId: payment.id } })).toBe(0);
  });

  it('accepts a correctly signed Chapa callback and verifies it', async () => {
    const auction = await createOpenAuction(prisma);
    const user = await createBidder(prisma);
    const payment = await createPendingPayment(prisma, {
      userId: user.id,
      auctionId: auction.id,
      provider: 'CHAPA',
    });

    const { raw, signature } = chapaCallback(payment.txRef);
    // Chapa's base URL points nowhere in tests, so verify fails and the API says so
    // rather than believing the callback: the payment must not move.
    await postWebhook('chapa', raw, { 'Chapa-Signature': signature }).expect(502);

    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(stored.status).toBe('PENDING');
    // The callback itself was filed before the verify attempt.
    expect(await prisma.paymentEvent.count({ where: { paymentId: payment.id } })).toBe(1);
  });

  it('changes nothing when the callback says paid but verify says pending', async () => {
    const { payment } = await pendingBid();
    // The mock wallet has no record of this reference, so verify answers PENDING.

    let notifications = 0;
    events.on(DomainEvent.BIDS_CONFIRMED, () => {
      notifications += 1;
    });

    await postWebhook('mock', JSON.stringify({ tx_ref: payment.txRef, status: 'success' })).expect(
      200,
    );

    const stored = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { bids: true },
    });
    expect(stored.status).toBe('PENDING');
    expect(stored.paidAt).toBeNull();
    expect(stored.bids[0].status).toBe('PENDING_PAYMENT');
    expect(notifications).toBe(0);
  });

  it('answers 200 for a reference it has never heard of', async () => {
    const response = await postWebhook(
      'mock',
      JSON.stringify({ tx_ref: 'LUB-NOTHING' }),
    ).expect(200);
    expect(response.body).toEqual({ received: true, known: false });
  });

  it('404s a provider that is not switched on', async () => {
    await postWebhook('telebirr', JSON.stringify({ tx_ref: 'LUB-NOTHING' })).expect(404);
  });

  it('redirects the bidder back to the web app after verifying', async () => {
    const { payment, user } = await pendingBid();
    await prisma.user.update({ where: { id: user.id }, data: { language: 'en' } });
    mock.markPaid(payment.txRef, { amountSantim: payment.amountSantim, paidAt: new Date() });

    const response = await request(app.getHttpServer())
      .get(`${API}/payments/return/mock`)
      .query({ tx_ref: payment.txRef })
      .expect(302);

    expect(response.headers.location).toBe(
      `http://localhost:3000/en/payment/result?paymentId=${payment.id}`,
    );
    expect(response.headers['cache-control']).toBe('no-store');

    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(stored.status).toBe('PAID');
  });

  it('still redirects when it has no record of the reference', async () => {
    const response = await request(app.getHttpServer())
      .get(`${API}/payments/return/mock`)
      .query({ tx_ref: 'LUB-NOTHING' })
      .expect(302);

    expect(response.headers.location).toBe(
      'http://localhost:3000/am/payment/result?status=unknown',
    );
  });
});
