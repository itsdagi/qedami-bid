import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ErrorCode } from '@qedami/shared';
import { PrismaService } from '../../src/infra/prisma.service';
import { RATE_LIMIT_RULES, RateLimitGroup } from '../../src/modules/security';
import { createOpenAuction } from '../factories/auctions';
import { createOrder } from '../factories/orders';
import { chapaCallback } from '../factories/payments';
import { closeApp, createTestApp } from '../utils/test-app';
import {
  API,
  asUser,
  clearRateLimits,
  login,
  requestOtp,
  signUp,
  signUpAdmin,
  STRONG_PASSWORD,
  type AuthedSession,
} from '../utils/auth';

/**
 * B13's rate limits and the parts of the security checklist a test can prove.
 *
 * This is the one suite that runs with `RATE_LIMITS_ENABLED` on. Everywhere else it is
 * off: hundreds of fixture requests all come from `127.0.0.1`, and a limiter counting
 * them would make every other spec depend on how many requests its neighbours made.
 */
describe('security (B13)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let before: string | undefined;

  beforeAll(async () => {
    before = process.env.RATE_LIMITS_ENABLED;
    process.env.RATE_LIMITS_ENABLED = 'true';
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
    if (before === undefined) delete process.env.RATE_LIMITS_ENABLED;
    else process.env.RATE_LIMITS_ENABLED = before;
  });

  beforeEach(async () => {
    // The shared groups are counted in Postgres, so a clean table is a clean slate.
    await clearRateLimits(prisma);
  });

  // --- login: 10 a minute by address ----------------------------------------

  describe('POST /auth/login', () => {
    /**
     * A different number every attempt. B2's lockout counts failures per phone and
     * would answer `LOGIN_LOCKED` at the sixth; the limit under test is the address.
     */
    function attempt(index: number): request.Test {
      return login(app, `+2519110${String(100000 + index).slice(-5)}`, 'whatever-is-wrong');
    }

    it('refuses the eleventh attempt in a minute from one address', async () => {
      for (let index = 1; index <= RATE_LIMIT_RULES.login.limit; index += 1) {
        await attempt(index).expect(401);
      }

      const blocked = await attempt(99).expect(429);
      expect(blocked.body.error.code).toBe(ErrorCode.RATE_LIMITED);
      expect(blocked.body.error.details).toMatchObject({ limit: 10, windowSeconds: 60 });
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(blocked.headers['retry-after'])).toBeLessThanOrEqual(60);
    });

    it('says how much of the allowance is left', async () => {
      const first = await attempt(1).expect(401);
      expect(first.headers['x-ratelimit-limit']).toBe('10');
      expect(first.headers['x-ratelimit-remaining']).toBe('9');

      const second = await attempt(2).expect(401);
      expect(second.headers['x-ratelimit-remaining']).toBe('8');
    });

    it('counts a successful login too, and the counter is the address', async () => {
      const user = await signUp(app, prisma, { phone: '0941300001' });
      await clearRateLimits(prisma);

      const ok = await login(app, user.phone, STRONG_PASSWORD).expect(200);
      expect(ok.headers['x-ratelimit-remaining']).toBe('9');
    });
  });

  // --- the OTP route keeps B2's own throttle --------------------------------

  it('leaves POST /auth/otp/request to B2, which answers OTP_RATE_LIMITED', async () => {
    await requestOtp(app, '0941300002').expect(200);

    const blocked = await requestOtp(app, '0941300002').expect(429);
    expect(blocked.body.error.code).toBe(ErrorCode.OTP_RATE_LIMITED);
    expect(blocked.body.error.details).toHaveProperty('retryAfterSeconds');
  });

  // --- bids: 10 a minute by account -----------------------------------------

  describe('POST /auctions/:id/bids', () => {
    it('counts bids per account, not per address', async () => {
      const auction = await createOpenAuction(prisma);
      const one = await signUp(app, prisma, { phone: '0941300010' });
      const two = await signUp(app, prisma, { phone: '0941300011' });
      await clearRateLimits(prisma);

      const place = (who: AuthedSession, amount: number): request.Test =>
        asUser(app, who, 'post', `${API}/auctions/${auction.id}/bids`, {
          amountsSantim: [amount],
        });

      // What the first ten answer does not matter — B6's own limits refuse most of
      // them. The limiter counts requests, and the eleventh is over.
      for (let index = 0; index < RATE_LIMIT_RULES.bid.limit; index += 1) {
        await place(one, 100 + index);
      }

      const blocked = await place(one, 999).expect(429);
      expect(blocked.body.error.code).toBe(ErrorCode.RATE_LIMITED);
      expect(blocked.body.error.details).toMatchObject({ limit: 10 });

      // The other account's allowance is untouched.
      const other = await place(two, 1_234);
      expect(other.status).not.toBe(429);
      expect(other.headers['x-ratelimit-remaining']).toBe('9');
    });
  });

  // --- webhooks: 600 a minute by provider -----------------------------------

  it('gives a webhook its provider its own allowance of 600', async () => {
    const { raw, signature } = chapaCallback('no-such-reference');

    const response = await request(app.getHttpServer())
      .post(`${API}/payments/webhooks/chapa`)
      .set('Content-Type', 'application/json')
      .set('Chapa-Signature', signature)
      .send(raw)
      .expect(200);

    expect(response.headers['x-ratelimit-limit']).toBe('600');
    expect(response.headers['x-ratelimit-remaining']).toBe('599');

    // A callback from a different provider has its own counter.
    const mock = await request(app.getHttpServer())
      .post(`${API}/payments/webhooks/mock`)
      .send({ tx_ref: 'no-such-reference' });
    expect(mock.headers['x-ratelimit-remaining']).toBe('599');
  });

  // --- admin: 300 a minute by user, one budget for the whole surface --------

  describe('/admin', () => {
    it('gives the whole back office one budget of 300 per member of staff', async () => {
      const admin = await signUpAdmin(app, prisma, '0941300020');
      await clearRateLimits(prisma);

      const metrics = await asUser(app, admin, 'get', `${API}/admin/metrics`).expect(200);
      expect(metrics.headers['x-ratelimit-limit']).toBe('300');
      expect(metrics.headers['x-ratelimit-remaining']).toBe('299');

      // A different admin endpoint spends the same allowance, because it is a budget
      // for the surface rather than for one route.
      const users = await asUser(app, admin, 'get', `${API}/admin/users`).expect(200);
      expect(users.headers['x-ratelimit-remaining']).toBe('298');
    });

    it('is matched by path, so a staff route cannot forget to be limited', async () => {
      const admin = await signUpAdmin(app, prisma, '0941300021');
      await clearRateLimits(prisma);

      // `/admin/fraud-flags` carries no decorator of its own.
      const flags = await asUser(app, admin, 'get', `${API}/admin/fraud-flags`).expect(200);
      expect(flags.headers['x-ratelimit-limit']).toBe('300');
    });
  });

  // --- the default group ----------------------------------------------------

  it('counts everything else at 120 a minute per endpoint', async () => {
    const response = await request(app.getHttpServer()).get(`${API}/auctions`).expect(200);

    expect(response.headers['x-ratelimit-limit']).toBe(
      String(RATE_LIMIT_RULES[RateLimitGroup.DEFAULT].limit),
    );
    expect(Number(response.headers['x-ratelimit-remaining'])).toBeLessThan(120);
  });

  // --- a user can only ever read their own ----------------------------------

  describe('reads are scoped to the token, never to the body', () => {
    let a: AuthedSession;
    let b: AuthedSession;

    beforeAll(async () => {
      a = await signUp(app, prisma, { phone: '0941300030' });
      b = await signUp(app, prisma, { phone: '0941300031' });
    });

    it("answers 404 for another user's payment", async () => {
      const auction = await createOpenAuction(prisma);
      const checkout = await asUser(app, b, 'post', `${API}/auctions/${auction.id}/bids`, {
        amountsSantim: [137],
      }).expect(201);
      const paymentId = checkout.body.paymentId;

      // B can see it; A cannot tell it exists.
      await asUser(app, b, 'get', `${API}/payments/${paymentId}`).expect(200);
      const denied = await asUser(app, a, 'get', `${API}/payments/${paymentId}`).expect(404);
      expect(denied.body.error.code).toBe(ErrorCode.NOT_FOUND);
    });

    it("answers 404 for another user's order", async () => {
      const order = await createOrder(prisma, b.userId);

      await asUser(app, b, 'get', `${API}/orders/${order.id}`).expect(200);
      await asUser(app, a, 'get', `${API}/orders/${order.id}`).expect(404);
    });

    it("never shows another user's amounts in an auction", async () => {
      const auction = await createOpenAuction(prisma);
      await asUser(app, b, 'post', `${API}/auctions/${auction.id}/bids`, {
        amountsSantim: [4_242],
      }).expect(201);

      const mine = await asUser(app, a, 'get', `${API}/auctions/${auction.id}/my-bids`).expect(200);
      expect(JSON.stringify(mine.body)).not.toContain('4242');
    });
  });

  // --- the headers in front of everything -----------------------------------

  describe('transport headers', () => {
    it('sets HSTS and the helmet defaults', async () => {
      const response = await request(app.getHttpServer()).get(`${API}/health`).expect(200);

      expect(response.headers['strict-transport-security']).toContain('max-age=');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('SAMEORIGIN');
      // Helmet removes the header that advertises the server.
      expect(response.headers['x-powered-by']).toBeUndefined();
    });

    it('answers a known origin and ignores an unknown one', async () => {
      const allowed = await request(app.getHttpServer())
        .get(`${API}/health`)
        .set('Origin', 'http://localhost:3000')
        .expect(200);
      expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');

      const stranger = await request(app.getHttpServer())
        .get(`${API}/health`)
        .set('Origin', 'http://evil.example')
        .expect(200);
      expect(stranger.headers['access-control-allow-origin']).toBeUndefined();
    });
  });
});
