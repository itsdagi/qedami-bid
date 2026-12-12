import request from 'supertest';
import type { Auction, OrderStatus } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Language, NotificationChannel, NotificationStatus } from '@qedami/shared';
import { closeApp, createTestApp } from '../utils/test-app';
import { API, asUser, lastSmsFor, signUp, type AuthedSession } from '../utils/auth';
import { FixedClock } from '../../src/common/clock';
import { DomainEvents } from '../../src/common/domain-events';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobRunner, JobsService, JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { ConsoleSmsProvider } from '../../src/modules/notifications/sms/console-sms.provider';
import { NotificationsService } from '../../src/modules/notifications';
import { MockProvider } from '../../src/modules/payments';
import { ResultsService } from '../../src/modules/results';
import { createAuctionRow, createOpenAuction, createPaidBid } from '../factories/auctions';
import { createPendingPayment } from '../factories/payments';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('notifications (B11)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let notifications: NotificationsService;
  let jobs: JobsService;
  let runner: JobRunner;
  let results: ResultsService;
  let events: DomainEvents;
  let sms: ConsoleSmsProvider;
  let mock: MockProvider;
  let user: AuthedSession;
  let auction: Auction;
  let nextPhone = 1;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    notifications = app.get(NotificationsService);
    jobs = app.get(JobsService);
    runner = app.get(JobRunner);
    results = app.get(ResultsService);
    events = app.get(DomainEvents);
    sms = app.get(ConsoleSmsProvider);
    mock = app.get(MockProvider);
    await prisma.truncateAllTables();
    user = await signUp(app, prisma, { phone: '0947001001' });
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.notification.deleteMany({});
    await prisma.job.deleteMany({});
    await prisma.systemState.deleteMany({});
    await prisma.bid.deleteMany({});
    await prisma.paymentEvent.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.order.deleteMany({});
    await prisma.auctionResult.deleteMany({});
    await prisma.auction.deleteMany({});
    sms.clear();
    mock.clear();
    auction = await createOpenAuction(prisma, { titleEn: 'Samsung A55', titleAm: 'ሳምሱንግ A55' });
  });

  /** A second bidder with no session, for the lists that go to everybody. */
  async function otherBidder(language: Language = Language.en) {
    nextPhone += 1;
    const session = await signUp(app, prisma, {
      phone: `0948${String(nextPhone).padStart(6, '0')}`,
    });
    await prisma.user.update({ where: { id: session.userId }, data: { language } });
    return session;
  }

  async function rowsFor(userId: string) {
    return prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** The real path from "the provider says it is paid" to a confirmed bid. */
  async function payFor(session: AuthedSession, amountsSantim: number[]) {
    const payment = await createPendingPayment(prisma, {
      userId: session.userId,
      auctionId: auction.id,
      amountsSantim,
    });
    mock.markPaid(payment.txRef, {
      amountSantim: payment.amountSantim,
      paidAt: new Date(),
    });

    await request(app.getHttpServer())
      .post(`${API}/payments/webhooks/mock`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ tx_ref: payment.txRef, status: 'success' }))
      .expect(200);

    await events.settled();
    return payment;
  }

  // --- the endpoints --------------------------------------------------------

  describe('GET /me/notifications', () => {
    it('lists the in-app messages, newest first, with the text rendered', async () => {
      await notifications.notify(user.userId, 'RESULTS_OUT', { title: 'Samsung A55' });
      await notifications.notify(user.userId, 'PAYMENT_FAILED', { title: 'Samsung A55' });

      const response = await asUser(app, user, 'get', `${API}/me/notifications`)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');

      expect(response.body.data).toHaveLength(2);
      expect(response.body.data[0]).toMatchObject({
        template: 'PAYMENT_FAILED',
        channel: 'IN_APP',
        status: 'SENT',
        readAt: null,
      });
      expect(response.body.data[0].text).toContain('did not go through');
      expect(response.body.data[1].template).toBe('RESULTS_OUT');
    });

    it('does not list what went to the phone', async () => {
      await notifications.notify(user.userId, 'ORDER_SHIPPED', { title: 'Samsung A55' });

      const response = await asUser(app, user, 'get', `${API}/me/notifications`).expect(200);

      // One of each was written; only the in-app one belongs in the inbox.
      expect(await rowsFor(user.userId)).toHaveLength(2);
      expect(response.body.data).toHaveLength(1);
      expect(response.body.data[0].channel).toBe('IN_APP');
    });

    it('pages with a cursor', async () => {
      for (const title of ['One', 'Two', 'Three']) {
        await notifications.notify(user.userId, 'RESULTS_OUT', { title });
      }

      const first = await asUser(app, user, 'get', `${API}/me/notifications?limit=2`).expect(200);
      expect(first.body.data).toHaveLength(2);
      expect(first.body.meta.nextCursor).not.toBeNull();

      const second = await asUser(
        app,
        user,
        'get',
        `${API}/me/notifications?limit=2&cursor=${first.body.meta.nextCursor}`,
      ).expect(200);

      expect(second.body.data).toHaveLength(1);
      expect(second.body.meta.nextCursor).toBeNull();
      expect(second.body.data[0].data.title).toBe('One');
    });

    it('needs a session', async () => {
      await request(app.getHttpServer()).get(`${API}/me/notifications`).expect(401);
    });
  });

  describe('reading them', () => {
    it('drops the unread count to zero on read-all', async () => {
      await notifications.notify(user.userId, 'RESULTS_OUT', { title: 'One' });
      await notifications.notify(user.userId, 'RESULTS_OUT', { title: 'Two' });

      const before = await asUser(app, user, 'get', `${API}/me/notifications/unread-count`)
        .expect(200);
      expect(before.body).toEqual({ unread: 2 });

      const readAll = await asUser(app, user, 'post', `${API}/me/notifications/read-all`)
        .expect(200);
      expect(readAll.body).toEqual({ read: 2 });

      const after = await asUser(app, user, 'get', `${API}/me/notifications/unread-count`)
        .expect(200);
      expect(after.body).toEqual({ unread: 0 });
    });

    it('marks one read, and says so again if asked twice', async () => {
      const [queued] = await notifications.notify(user.userId, 'RESULTS_OUT', { title: 'One' });

      const first = await asUser(
        app,
        user,
        'post',
        `${API}/me/notifications/${queued.id}/read`,
      ).expect(200);
      expect(first.body.readAt).not.toBeNull();

      const again = await asUser(
        app,
        user,
        'post',
        `${API}/me/notifications/${queued.id}/read`,
      ).expect(200);
      // The first time stands: being read twice does not move the timestamp.
      expect(again.body.readAt).toBe(first.body.readAt);
    });

    it('will not read, or even admit to, somebody else’s message', async () => {
      const other = await otherBidder();
      const [theirs] = await notifications.notify(other.userId, 'RESULTS_OUT', { title: 'One' });

      await asUser(app, user, 'post', `${API}/me/notifications/${theirs.id}/read`).expect(404);

      const stored = await prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } });
      expect(stored.readAt).toBeNull();
    });

    it('counts only the inbox, so an SMS cannot stick in the badge', async () => {
      await notifications.notify(user.userId, 'WINNER_REMINDER', { title: 'One', hours: 2 });

      // SMS only: delivered to a phone, with no "read" to report.
      expect(await rowsFor(user.userId)).toHaveLength(1);
      const count = await asUser(app, user, 'get', `${API}/me/notifications/unread-count`)
        .expect(200);
      expect(count.body).toEqual({ unread: 0 });
    });
  });

  // --- language -------------------------------------------------------------

  it('writes to a user with language am in Amharic', async () => {
    const amharic = await otherBidder(Language.am);

    await notifications.notify(amharic.userId, 'RESULTS_OUT', {
      title: 'Samsung A55',
      titleAm: 'ሳምሱንግ A55',
    });

    const response = await asUser(app, amharic, 'get', `${API}/me/notifications`).expect(200);
    expect(response.body.data[0].text).toContain('ውጤት ወጥቷል');
    expect(response.body.data[0].text).toContain('ሳምሱንግ A55');
  });

  it('follows the language the user reads now, not the one they read then', async () => {
    const amharic = await otherBidder(Language.am);
    await notifications.notify(amharic.userId, 'RESULTS_OUT', { title: 'Samsung A55' });

    await prisma.user.update({
      where: { id: amharic.userId },
      data: { language: Language.en },
    });

    const response = await asUser(app, amharic, 'get', `${API}/me/notifications`).expect(200);
    expect(response.body.data[0].text).toContain('results for Samsung A55 are out');
  });

  // --- quiet hours ----------------------------------------------------------

  describe('quiet hours', () => {
    /**
     * 23:00 in Addis Ababa (20:00 UTC) tomorrow, and the 07:00 the held SMS waits
     * for. Taken from the real clock rather than written down: the runner works off
     * the real clock, so a fixed date eventually slips into the past and the pass
     * these tests run sends the message they expect to be still waiting.
     */
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const lateEvening = new Date(
      Date.UTC(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth(), tomorrow.getUTCDate(), 20),
    );
    /** 23:00 Addis plus eight hours is 07:00 Addis the next morning. */
    const nextMorning = new Date(lateEvening.getTime() + 8 * 60 * 60 * 1000);

    function serviceAt(now: Date): NotificationsService {
      return new NotificationsService(prisma, jobs, sms, new FixedClock(now));
    }

    it('shows a result at once and holds the SMS until 07:00', async () => {
      const queued = await serviceAt(lateEvening).notify(user.userId, 'BIDS_LATE_REFUND', {
        title: 'Samsung A55',
      });

      const inApp = queued.find((row) => row.channel === NotificationChannel.IN_APP);
      const text = queued.find((row) => row.channel === NotificationChannel.SMS);

      // In-app is delivered by being written: it is on the screen at 23:00.
      expect(inApp).toMatchObject({ status: NotificationStatus.SENT, sendAt: null });

      // The SMS waits for the morning: 07:00 in Addis Ababa is 04:00 UTC.
      expect(text?.status).toBe(NotificationStatus.QUEUED);
      expect(text?.sendAt).toBe(nextMorning.toISOString());

      const job = await jobs.findByUniqueKey(`${JobType.NOTIFICATION_SEND}:${text?.id}`);
      expect(job?.runAt.toISOString()).toBe(nextMorning.toISOString());

      // And nothing has gone to the phone in the meantime.
      await runner.runOnce();
      expect(() => lastSmsFor(app, user.phone)).toThrow(/No SMS/);
    });

    it('sends a winner message whatever the hour', async () => {
      const queued = await serviceAt(lateEvening).notify(user.userId, 'YOU_WON', {
        title: 'Samsung A55',
        amountSantim: 13_700,
        hours: 48,
      });

      const text = queued.find((row) => row.channel === NotificationChannel.SMS);
      // Not held: `sendAt` is the moment it was queued, quiet hours or not.
      expect(text?.sendAt).toBe(lateEvening.toISOString());

      // The runner works off the real clock, so bring the row's turn forward and
      // let the queue do what it would have done at 23:00.
      await prisma.job.updateMany({
        where: { uniqueKey: `${JobType.NOTIFICATION_SEND}:${text?.id}` },
        data: { runAt: new Date(Date.now() - MINUTE) },
      });
      await runner.runOnce();
      expect(lastSmsFor(app, user.phone)).toContain('You won');
    });

    it('sends a daytime message straight away', async () => {
      const midday = new Date(lateEvening.getTime() - 11 * 60 * 60 * 1000);
      const queued = await serviceAt(midday).notify(user.userId, 'BIDS_LATE_REFUND', {
        title: 'Samsung A55',
      });

      const text = queued.find((row) => row.channel === NotificationChannel.SMS);
      expect(text?.sendAt).toBe(midday.toISOString());
    });
  });

  // --- the gateway ----------------------------------------------------------

  describe('when the gateway is down', () => {
    it('does not fail the payment webhook, and retries the message', async () => {
      const outage = jest
        .spyOn(sms, 'send')
        .mockRejectedValue(new Error('gateway timeout'));

      try {
        // A payment that arrives after the close: SMS and in-app, so the gateway is
        // in the path of a webhook.
        await prisma.auction.update({
          where: { id: auction.id },
          data: { status: 'CLOSED', closesAt: new Date(Date.now() - MINUTE) },
        });
        const payment = await payFor(user, [137]);

        const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
        expect(stored.status).toBe('REFUND_PENDING');

        const rows = await rowsFor(user.userId);
        expect(rows.map((row) => row.template)).toContain('BIDS_LATE_REFUND');

        const text = rows.find((row) => row.channel === NotificationChannel.SMS);
        expect(text?.status).toBe(NotificationStatus.QUEUED);

        // Three passes, three attempts, then the message is marked FAILED and the
        // job with it. Nothing about the payment changes.
        const key = `${JobType.NOTIFICATION_SEND}:${text?.id}`;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          await prisma.job.updateMany({
            where: { uniqueKey: key },
            data: { runAt: new Date(Date.now() - MINUTE) },
          });
          await runner.runOnce();
        }

        const job = await jobs.findByUniqueKey(key);
        expect(job).toMatchObject({ status: 'FAILED', attempts: 3 });

        const failed = await prisma.notification.findUniqueOrThrow({ where: { id: text?.id } });
        expect(failed.status).toBe(NotificationStatus.FAILED);

        // The money carried on regardless: the refund job ran in those same passes.
        const settled = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
        expect(settled.status).toBe('REFUNDED');
      } finally {
        outage.mockRestore();
      }
    });

    it('marks a message sent once the gateway takes it', async () => {
      const queued = await notifications.notify(user.userId, 'ORDER_SHIPPED', {
        title: 'Samsung A55',
      });

      // `ORDER_SHIPPED` is not urgent, so a run after 22:00 Addis would queue it for
      // 07:00 and this test would depend on the hour it is run at. Bring its turn
      // forward and let the queue do what it would have done in the morning.
      const text = queued.find((row) => row.channel === NotificationChannel.SMS);
      await prisma.job.updateMany({
        where: { uniqueKey: `${JobType.NOTIFICATION_SEND}:${text?.id}` },
        data: { runAt: new Date(Date.now() - MINUTE) },
      });
      await runner.runOnce();

      const sent = await prisma.notification.findUniqueOrThrow({ where: { id: text?.id } });
      expect(sent.status).toBe(NotificationStatus.SENT);
      expect(sent.sentAt).not.toBeNull();
      expect(lastSmsFor(app, user.phone)).toContain('on its way');
    });
  });

  // --- what the rest of the platform says -----------------------------------

  describe('the events B5 to B9 publish', () => {
    it('confirms the bids, listing the amounts', async () => {
      await payFor(user, [137, 250]);

      const rows = await rowsFor(user.userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        template: 'BIDS_CONFIRMED',
        channel: NotificationChannel.IN_APP,
      });
      expect(rows[0].data).toMatchObject({ amounts: [137, 250], title: 'Samsung A55' });

      const response = await asUser(app, user, 'get', `${API}/me/notifications`).expect(200);
      expect(response.body.data[0].text).toContain('1.37, 2.50');
    });

    it('tells a user their payment failed', async () => {
      const payment = await createPendingPayment(prisma, {
        userId: user.userId,
        auctionId: auction.id,
        amountsSantim: [137],
      });
      mock.setResult(payment.txRef, { status: 'FAILED' });

      await request(app.getHttpServer())
        .post(`${API}/payments/webhooks/mock`)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ tx_ref: payment.txRef, status: 'failed' }))
        .expect(200);
      await events.settled();

      const rows = await rowsFor(user.userId);
      expect(rows.map((row) => row.template)).toEqual(['PAYMENT_FAILED']);
    });

    it('tells every participant the results are out, and the winner that they won', async () => {
      const closesAt = new Date(Date.now() - HOUR);
      const closed = await createAuctionRow(prisma, {
        status: 'CLOSED',
        startsAt: new Date(closesAt.getTime() - 24 * HOUR),
        closesAt,
        resultsAt: new Date(closesAt.getTime() + 15 * MINUTE),
        titleEn: 'Samsung A55',
        titleAm: 'ሳምሱንግ A55',
      });
      const loser = await otherBidder();

      // The winner holds the lowest unique amount.
      await createPaidBid(prisma, { auctionId: closed.id, userId: user.userId, amountSantim: 100 });
      await createPaidBid(prisma, { auctionId: closed.id, userId: loser.userId, amountSantim: 200 });

      await results.settleAuction(closed.id);
      await events.settled();

      const winner = await rowsFor(user.userId);
      expect(winner.map((row) => `${row.template}:${row.channel}`).sort()).toEqual([
        'RESULTS_OUT:IN_APP',
        'YOU_WON:IN_APP',
        'YOU_WON:SMS',
      ]);

      const other = await rowsFor(loser.userId);
      expect(other.map((row) => row.template)).toEqual(['RESULTS_OUT']);

      // The winner's SMS is urgent, so one pass is enough to deliver it.
      await runner.runOnce();
      expect(lastSmsFor(app, user.phone)).toMatch(/You won/);
    });

    it('tells a winner their prize is on the way', async () => {
      const { bid } = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: user.userId,
        amountSantim: 137,
      });
      await prisma.notification.deleteMany({});

      const order = await prisma.order.create({
        data: {
          auctionId: auction.id,
          userId: user.userId,
          bidId: bid.id,
          itemSantim: 13_700,
          deliveryFeeSantim: 0,
          totalSantim: 13_700,
          dueAt: new Date(Date.now() + 48 * HOUR),
          status: 'PREPARING',
          recipientName: 'Kebede Alemu',
          recipientPhone: '0911234567',
          city: 'Addis Ababa',
          subCity: 'Bole',
          addressLine: 'Woreda 03',
        },
      });

      const admin = await prisma.user.update({
        where: { id: (await otherBidder()).userId },
        data: { role: 'ADMIN' },
      });

      const { OrdersService } = await import('../../src/modules/orders');
      await app
        .get(OrdersService)
        .setStatus(order.id, { status: 'SHIPPED', trackingNote: 'Handover Friday' }, admin.id);
      await events.settled();

      const rows = await rowsFor(user.userId);
      expect(rows.map((row) => row.template)).toEqual(['ORDER_SHIPPED', 'ORDER_SHIPPED']);
    });
  });

  // --- the jobs this section owns -------------------------------------------

  describe('auction.closing-soon', () => {
    it('warns the bidders who have paid, an hour before the close', async () => {
      await payFor(user, [137]);
      const unpaid = await otherBidder();
      await createPendingPayment(prisma, {
        userId: unpaid.userId,
        auctionId: auction.id,
        amountsSantim: [250],
      });
      await prisma.notification.deleteMany({});

      await jobs.enqueue(
        JobType.AUCTION_CLOSING_SOON,
        { auctionId: auction.id },
        { uniqueKey: uniqueKeyFor(JobType.AUCTION_CLOSING_SOON, auction.id) },
      );
      await runner.runOnce();

      expect((await rowsFor(user.userId)).map((row) => row.template)).toEqual([
        'AUCTION_CLOSING_SOON',
      ]);
      // Nothing was staked, so there is nothing to warn the other bidder about.
      expect(await rowsFor(unpaid.userId)).toHaveLength(0);
    });

    it('says nothing about an auction that has already closed', async () => {
      await payFor(user, [137]);
      await prisma.notification.deleteMany({});
      await prisma.auction.update({ where: { id: auction.id }, data: { status: 'CLOSED' } });

      await jobs.enqueue(JobType.AUCTION_CLOSING_SOON, { auctionId: auction.id });
      await runner.runOnce();

      expect(await rowsFor(user.userId)).toHaveLength(0);
    });

    it('is not sent to a user who has excluded themselves', async () => {
      await payFor(user, [137]);
      await prisma.notification.deleteMany({});
      await prisma.selfExclusion.create({
        data: {
          userId: user.userId,
          type: 'BREAK',
          startsAt: new Date(Date.now() - HOUR),
          endsAt: new Date(Date.now() + 7 * 24 * HOUR),
        },
      });

      try {
        await jobs.enqueue(JobType.AUCTION_CLOSING_SOON, { auctionId: auction.id });
        await runner.runOnce();

        // A break is a break: nothing invites them back to bidding.
        expect(await rowsFor(user.userId)).toHaveLength(0);
      } finally {
        await prisma.selfExclusion.deleteMany({ where: { userId: user.userId } });
      }
    });
  });

  describe('order.reminder', () => {
    async function awaitingOrder(status: OrderStatus = 'AWAITING_PAYMENT') {
      const { bid } = await createPaidBid(prisma, {
        auctionId: auction.id,
        userId: user.userId,
        amountSantim: 137,
      });
      await prisma.notification.deleteMany({});

      return prisma.order.create({
        data: {
          auctionId: auction.id,
          userId: user.userId,
          bidId: bid.id,
          itemSantim: 13_700,
          deliveryFeeSantim: 0,
          totalSantim: 13_700,
          dueAt: new Date(Date.now() + 2 * HOUR),
          status,
        },
      });
    }

    it('reminds a winner who has not paid, saying how long is left', async () => {
      const order = await awaitingOrder();

      await jobs.enqueue(JobType.ORDER_REMINDER, { orderId: order.id, hoursBefore: 2 });
      await runner.runOnce();

      const rows = await rowsFor(user.userId);
      expect(rows.map((row) => row.template)).toEqual(['WINNER_REMINDER']);
      expect(rows[0].data).toMatchObject({ hours: 2 });
      expect(lastSmsFor(app, user.phone)).toContain('2 hours left');
    });

    it('says nothing to a winner who has already paid', async () => {
      const order = await awaitingOrder('PAID');

      await jobs.enqueue(JobType.ORDER_REMINDER, { orderId: order.id, hoursBefore: 24 });
      await runner.runOnce();

      expect(await rowsFor(user.userId)).toHaveLength(0);
    });
  });

  it('refuses to queue a message that must be sent in the request', async () => {
    // A queued OTP would mean the code sitting in a row anybody with database
    // access could read.
    await expect(
      notifications.notify(user.userId, 'OTP', { code: '123456', minutes: 5 }),
    ).rejects.toThrow(/never queued/);

    expect(await rowsFor(user.userId)).toHaveLength(0);
  });

  it('says nothing to a closed account', async () => {
    const closed = await otherBidder();
    await prisma.user.update({ where: { id: closed.userId }, data: { status: 'CLOSED' } });

    expect(await notifications.notify(closed.userId, 'RESULTS_OUT', { title: 'One' })).toEqual([]);
    expect(await rowsFor(closed.userId)).toHaveLength(0);
  });
});
