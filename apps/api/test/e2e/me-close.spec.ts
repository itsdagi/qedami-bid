import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { createOrder } from '../factories/orders';
import {
  API,
  STRONG_PASSWORD,
  asUser,
  clearRateLimits,
  login,
  parseSetCookies,
  signIn,
  signUp,
  type AuthedSession,
} from '../utils/auth';

describe('closing an account (B3)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await clearRateLimits(prisma);
  });

  it('returns 409 ORDER_PENDING while a won item is still being settled', async () => {
    const session = await signUp(app, prisma, { phone: '0935000001' });
    const order = await createOrder(prisma, session.userId, 'AWAITING_PAYMENT');

    const response = await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(409);

    expect(response.body.error.code).toBe('ORDER_PENDING');
    expect(response.body.error.details).toMatchObject({
      orderId: order.id,
      status: 'AWAITING_PAYMENT',
    });

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.status).toBe('ACTIVE');
  });

  it.each([
    ['PAID', '0935001001'],
    ['PREPARING', '0935001002'],
    ['SHIPPED', '0935001003'],
  ] as const)('also refuses while an order is %s', async (status, phone) => {
    const session = await signUp(app, prisma, { phone });
    await createOrder(prisma, session.userId, status);

    const response = await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(409);

    expect(response.body.error.code).toBe('ORDER_PENDING');
  });

  it.each([
    ['DELIVERED', '0935002001'],
    ['FORFEITED', '0935002002'],
  ] as const)('allows closing once an order is %s', async (status, phone) => {
    const session = await signUp(app, prisma, { phone });
    await createOrder(prisma, session.userId, status);

    await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.status).toBe('CLOSED');
  });

  it('refuses the wrong password and leaves the account open', async () => {
    const session = await signUp(app, prisma, { phone: '0935000003' });

    const response = await asUser(app, session, 'post', `${API}/me/close`, {
      password: 'not-the-password-1',
    }).expect(401);

    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.status).toBe('ACTIVE');
  });

  it('closes the account, revokes every session and clears the cookies', async () => {
    const session = await signUp(app, prisma, { phone: '0935000004' });
    const otherDevice = await signIn(app, session.phone);

    const response = await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);

    expect(response.body).toEqual({ ok: true, status: 'CLOSED', revokedSessions: 2 });

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.status).toBe('CLOSED');

    expect(await prisma.session.count({ where: { userId: session.userId, revokedAt: null } })).toBe(
      0,
    );

    const cookies = parseSetCookies(response);
    for (const name of ['access_token', 'refresh_token', 'csrf_token']) {
      expect(cookies.get(name)?.value).toBe('');
    }

    // Neither device can refresh its way back in.
    await asUser(app, session, 'post', `${API}/auth/refresh`).expect(401);
    await asUser(app, otherDevice, 'post', `${API}/auth/refresh`).expect(401);
  });

  it('keeps the bid and payment history: the row stays, only the status changes', async () => {
    const session = await signUp(app, prisma, { phone: '0935000005' });
    await createOrder(prisma, session.userId, 'DELIVERED');

    await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);

    const stored = await prisma.user.findUnique({ where: { id: session.userId } });
    expect(stored).not.toBeNull();
    expect(stored?.phone).toBe('+251935000005');
    expect(await prisma.order.count({ where: { userId: session.userId } })).toBe(1);
  });

  it('refuses the closed account a new login, as if the password were wrong', async () => {
    const session = await signUp(app, prisma, { phone: '0935000006' });

    await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);

    await clearRateLimits(prisma);
    const response = await login(app, session.phone).expect(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('refuses to change anything on a closed account', async () => {
    const session = await signUp(app, prisma, { phone: '0935000007' });

    await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);

    // The access token is still inside its 15 minutes, so the refusal is the
    // account's status, not an expired token.
    const patched = await asUser(app, session, 'patch', `${API}/me`, {
      fullName: 'Back Again',
    }).expect(403);
    expect(patched.body.error.code).toBe('FORBIDDEN');

    const twice = await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(403);
    expect(twice.body.error.code).toBe('FORBIDDEN');
  });

  it('still answers GET /me, so the web app can explain what happened', async () => {
    const session = await signUp(app, prisma, { phone: '0935000008' });

    await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);

    const response = await asUser(app, session, 'get', `${API}/me`).expect(200);
    expect(response.body).toMatchObject({
      status: 'CLOSED',
      canBid: false,
      canBidReason: 'ACCOUNT_CLOSED',
    });
  });

  it('needs the CSRF header and a password', async () => {
    const session = await signUp(app, prisma, { phone: '0935000009' });

    const noCsrf = await request(app.getHttpServer())
      .post(`${API}/me/close`)
      .set('Cookie', session.cookies)
      .send({ password: STRONG_PASSWORD })
      .expect(403);
    expect(noCsrf.body.error.code).toBe('CSRF_FAILED');

    const noPassword = await asUser(app, session, 'post', `${API}/me/close`, {}).expect(400);
    expect(noPassword.body.error.code).toBe('VALIDATION_FAILED');

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.status).toBe('ACTIVE');
  });

  it('only closes the account that asked', async () => {
    const mine = await signUp(app, prisma, { phone: '0935000010' });
    const theirs = await signUp(app, prisma, { phone: '0935000011' });

    await asUser(app, mine, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);

    const other = await prisma.user.findUniqueOrThrow({ where: { id: theirs.userId } });
    expect(other.status).toBe('ACTIVE');
    expect(
      await prisma.session.count({ where: { userId: theirs.userId, revokedAt: null } }),
    ).toBeGreaterThan(0);
  });
});
