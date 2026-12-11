import request from 'supertest';
import type { Auction, Order } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, signUp, signUpAdmin, type AuthedSession } from '../utils/auth';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { MockProvider } from '../../src/modules/payments';
import { ResultsService } from '../../src/modules/results';
import { createAuctionRow, createPaidBid } from '../factories/auctions';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const ADDRESS = {
  recipientName: 'Kebede Alemu',
  recipientPhone: '0911234567',
  city: 'Addis Ababa',
  subCity: 'Bole',
  addressLine: 'Woreda 03, house 142, near Ramada Hotel',
};

describe('winner checkout (B9)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let results: ResultsService;
  let mock: MockProvider;
  let winner: AuthedSession;
  let stranger: AuthedSession;
  let admin: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    results = app.get(ResultsService);
    mock = app.get(MockProvider);
    await prisma.truncateAllTables();
    winner = await signUp(app, prisma, { phone: '0942001001' });
    stranger = await signUp(app, prisma, { phone: '0942001002' });
    admin = await signUpAdmin(app, prisma, '0942001003');
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    await prisma.order.deleteMany({});
    await prisma.auctionResult.deleteMany({});
    await prisma.paymentEvent.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.auctionAmount.deleteMany({});
    await prisma.auctionStats.deleteMany({});
    await prisma.auction.deleteMany({});
    mock.clear();
  });

  /** An auction this user has already won, with the order B7 opened for it. */
  async function wonAuction(
    amountSantim = 137,
    overrides: Record<string, unknown> = {},
  ): Promise<{ auction: Auction; order: Order }> {
    const closesAt = new Date(Date.now() - HOUR);
    const auction = await createAuctionRow(prisma, {
      status: 'CLOSED',
      startsAt: new Date(closesAt.getTime() - 24 * HOUR),
      closesAt,
      resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
      deliveryFeeSantim: 15_000,
      ...overrides,
    });
    await createPaidBid(prisma, { auctionId: auction.id, userId: winner.userId, amountSantim });

    await results.settleAuction(auction.id);
    const order = await prisma.order.findFirstOrThrow({ where: { auctionId: auction.id } });
    return { auction, order };
  }

  describe('GET /me/orders and GET /orders/:id', () => {
    it('shows the winner what they won, what they owe and by when', async () => {
      const { auction, order } = await wonAuction();

      const response = await asUser(app, winner, 'get', `${API}/orders/${order.id}`)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');

      expect(response.body).toMatchObject({
        id: order.id,
        status: 'AWAITING_PAYMENT',
        itemSantim: 137,
        deliveryFeeSantim: 15_000,
        totalSantim: 15_137,
        deliveryComplete: false,
        payment: null,
      });
      expect(response.body.auction).toMatchObject({ id: auction.id, slug: auction.slug });
      // Forty-eight hours by default, counted from the result.
      expect(Date.parse(response.body.dueAt)).toBeGreaterThan(Date.now() + 47 * HOUR);
    });

    it('lists the orders a winner holds, newest first', async () => {
      await wonAuction(137);
      await wonAuction(250);

      const response = await asUser(app, winner, 'get', `${API}/me/orders`).expect(200);

      expect(response.body.data).toHaveLength(2);
      expect(response.body.meta).toEqual({ nextCursor: null, count: 2 });
    });

    it('lets staff look, and nobody else', async () => {
      const { order } = await wonAuction();

      await asUser(app, admin, 'get', `${API}/orders/${order.id}`).expect(200);
      // 404, not 403: whose prize this is, is not a stranger's business.
      await asUser(app, stranger, 'get', `${API}/orders/${order.id}`).expect(404);
      await request(app.getHttpServer()).get(`${API}/orders/${order.id}`).expect(401);
    });

    it('shows a stranger nothing in their own list', async () => {
      await wonAuction();

      const response = await asUser(app, stranger, 'get', `${API}/me/orders`).expect(200);
      expect(response.body.data).toEqual([]);
    });
  });

  describe('PUT /orders/:id/delivery', () => {
    it('records where the prize is going', async () => {
      const { order } = await wonAuction();

      const response = await asUser(
        app,
        winner,
        'put',
        `${API}/orders/${order.id}/delivery`,
        ADDRESS,
      ).expect(200);

      expect(response.body.deliveryComplete).toBe(true);
      expect(response.body.delivery).toMatchObject({
        recipientName: 'Kebede Alemu',
        // Normalised on the way in, like every other phone number here.
        recipientPhone: '+251911234567',
        city: 'Addis Ababa',
        subCity: 'Bole',
        deliveryNote: null,
      });
    });

    it('can still be corrected after paying', async () => {
      const { order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      await prisma.order.update({ where: { id: order.id }, data: { status: 'PAID' } });

      const response = await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, {
        ...ADDRESS,
        subCity: 'Yeka',
        deliveryNote: 'Call on arrival',
      }).expect(200);

      expect(response.body.delivery).toMatchObject({
        subCity: 'Yeka',
        deliveryNote: 'Call on arrival',
      });
    });

    it('is closed once the prize is on its way', async () => {
      const { order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      await prisma.order.update({ where: { id: order.id }, data: { status: 'SHIPPED' } });

      const response = await asUser(
        app,
        winner,
        'put',
        `${API}/orders/${order.id}/delivery`,
        ADDRESS,
      ).expect(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    });

    it('refuses an incomplete address', async () => {
      const { order } = await wonAuction();

      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, {
        ...ADDRESS,
        city: '',
      }).expect(400);
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, {
        ...ADDRESS,
        recipientPhone: '12345',
      }).expect(400);
    });

    it('is nobody else’s to set', async () => {
      const { order } = await wonAuction();

      await asUser(app, stranger, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(404);
    });
  });

  describe('POST /orders/:id/pay', () => {
    it('refuses to take money before it knows where the prize goes', async () => {
      const { order } = await wonAuction();

      const response = await asUser(app, winner, 'post', `${API}/orders/${order.id}/pay`, {}).expect(
        409,
      );

      expect(response.body.error.code).toBe('DELIVERY_DETAILS_REQUIRED');
      expect(response.body.error.details.missing).toContain('addressLine');
      // The entry fee that won the auction is there; no prize payment is.
      expect(await prisma.payment.count({ where: { purpose: 'WINNER_ORDER' } })).toBe(0);
    });

    it('creates one checkout for the prize and its delivery', async () => {
      const { order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);

      const response = await asUser(app, winner, 'post', `${API}/orders/${order.id}/pay`, {
        method: 'telebirr',
      }).expect(201);

      expect(response.body.checkoutUrl).toContain('/mock-pay/');
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: response.body.paymentId },
      });
      expect(payment).toMatchObject({
        purpose: 'WINNER_ORDER',
        amountSantim: 15_137,
        status: 'PENDING',
        userId: winner.userId,
      });
      // The order points at its checkout, so the deadline job can verify it.
      expect(
        (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentId,
      ).toBe(payment.id);
    });

    it('never leaves a checkout open past the deadline', async () => {
      const { order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      // Five minutes left to pay: the fifteen-minute window must not outlast it.
      await prisma.order.update({
        where: { id: order.id },
        data: { dueAt: new Date(Date.now() + 5 * MINUTE) },
      });

      const response = await asUser(app, winner, 'post', `${API}/orders/${order.id}/pay`, {}).expect(
        201,
      );

      const due = (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).dueAt;
      expect(new Date(response.body.expiresAt).toISOString()).toBe(due.toISOString());
    });

    it('sends the winner back to a checkout that is still open', async () => {
      const { order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);

      const first = await asUser(app, winner, 'post', `${API}/orders/${order.id}/pay`, {}).expect(
        201,
      );
      const second = await asUser(app, winner, 'post', `${API}/orders/${order.id}/pay`, {}).expect(
        201,
      );

      expect(second.body.paymentId).toBe(first.body.paymentId);
      // The entry fee and this one checkout: asking twice did not open a second.
      expect(await prisma.payment.count({ where: { userId: winner.userId } })).toBe(2);
    });

    it('marks the order PAID when the provider confirms', async () => {
      const { auction, order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      const checkout = await asUser(
        app,
        winner,
        'post',
        `${API}/orders/${order.id}/pay`,
        {},
      ).expect(201);

      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: checkout.body.paymentId },
      });
      await request(app.getHttpServer()).post(`${API}/mock-pay/${payment.txRef}/pay`).expect(302);

      const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(stored.status).toBe('PAID');
      // The auction is not complete until the prize has actually been delivered.
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'RESULTED',
      );
    });

    it('refuses to charge twice for the same prize', async () => {
      const { order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      await prisma.order.update({ where: { id: order.id }, data: { status: 'PAID' } });

      const response = await asUser(app, winner, 'post', `${API}/orders/${order.id}/pay`, {}).expect(
        403,
      );
      expect(response.body.error.message).toContain('already PAID');
    });

    it('refuses to take money for a prize that has already passed on', async () => {
      const { order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      await prisma.order.update({ where: { id: order.id }, data: { status: 'FORFEITED' } });

      const response = await asUser(app, winner, 'post', `${API}/orders/${order.id}/pay`, {}).expect(
        403,
      );
      expect(response.body.error.message).toContain('deadline');
    });

    it('is nobody else’s to pay', async () => {
      const { order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);

      await asUser(app, stranger, 'post', `${API}/orders/${order.id}/pay`, {}).expect(404);
    });
  });

  describe('fulfilment', () => {
    async function paidOrder() {
      const { auction, order } = await wonAuction();
      await asUser(app, winner, 'put', `${API}/orders/${order.id}/delivery`, ADDRESS).expect(200);
      await prisma.order.update({ where: { id: order.id }, data: { status: 'PAID' } });
      return { auction, order };
    }

    it('moves an order from paid to delivered, and completes the auction', async () => {
      const { auction, order } = await paidOrder();

      for (const status of ['PREPARING', 'SHIPPED'] as const) {
        const response = await asUser(app, admin, 'post', `${API}/admin/orders/${order.id}/status`, {
          status,
        }).expect(200);
        expect(response.body.status).toBe(status);
      }

      const delivered = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/orders/${order.id}/status`,
        { status: 'DELIVERED', trackingNote: 'Handed over at the Bole office' },
      ).expect(200);

      expect(delivered.body).toMatchObject({
        status: 'DELIVERED',
        trackingNote: 'Handed over at the Bole office',
      });
      // The prize has reached the person who won it; nothing is left to do.
      expect((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status).toBe(
        'COMPLETED',
      );
    });

    it('will not skip from paid straight to shipped', async () => {
      const { order } = await paidOrder();

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/orders/${order.id}/status`,
        { status: 'SHIPPED' },
      ).expect(403);
      expect(response.body.error.details.allowedFrom).toEqual(['PREPARING']);
    });

    it('will not prepare an order nobody has paid for', async () => {
      const { order } = await wonAuction();

      await asUser(app, admin, 'post', `${API}/admin/orders/${order.id}/status`, {
        status: 'PREPARING',
      }).expect(403);
    });

    it('will not ship a prize with nowhere to send it', async () => {
      const { auction, order } = await wonAuction();
      expect(auction.id).toBeDefined();
      await prisma.order.update({ where: { id: order.id }, data: { status: 'PAID' } });
      await asUser(app, admin, 'post', `${API}/admin/orders/${order.id}/status`, {
        status: 'PREPARING',
      }).expect(200);

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/orders/${order.id}/status`,
        { status: 'SHIPPED' },
      ).expect(409);
      expect(response.body.error.code).toBe('DELIVERY_DETAILS_REQUIRED');
    });

    it('records who moved it', async () => {
      const { order } = await paidOrder();

      await asUser(app, admin, 'post', `${API}/admin/orders/${order.id}/status`, {
        status: 'PREPARING',
      }).expect(200);

      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { entityId: order.id, action: 'ORDER_STATUS_CHANGED' },
      });
      expect(entry.actorId).toBe(admin.userId);
      expect(entry.after).toMatchObject({ status: 'PREPARING' });
    });

    it('is admin-only', async () => {
      const { order } = await paidOrder();

      await asUser(app, winner, 'post', `${API}/admin/orders/${order.id}/status`, {
        status: 'PREPARING',
      }).expect(403);
      await request(app.getHttpServer())
        .post(`${API}/admin/orders/${order.id}/status`)
        .send({ status: 'PREPARING' })
        .expect(401);
    });

    it('refuses a status that is not part of fulfilment', async () => {
      const { order } = await paidOrder();

      await asUser(app, admin, 'post', `${API}/admin/orders/${order.id}/status`, {
        status: 'FORFEITED',
      }).expect(400);
    });
  });

  describe('the deadline is queued with the order', () => {
    it('schedules the expiry and both reminders', async () => {
      const { order } = await wonAuction();

      const expiry = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.ORDER_EXPIRE, order.id) },
      });
      expect(expiry.runAt.toISOString()).toBe(order.dueAt.toISOString());

      // B11 sends these; B9 only makes sure they are waiting.
      const reminders = await prisma.job.findMany({
        where: { type: JobType.ORDER_REMINDER },
        orderBy: { runAt: 'asc' },
      });
      expect(reminders).toHaveLength(2);
      expect(reminders.map((job) => (job.payload as { hoursBefore: number }).hoursBefore)).toEqual([
        24, 2,
      ]);
      expect(reminders.every((job) => job.status === 'PENDING')).toBe(true);
    });
  });
});
