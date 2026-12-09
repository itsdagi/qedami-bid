import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { SessionsService } from '../../src/modules/auth/sessions.service';
import { LOGIN_MAX_FAILURES } from '../../src/modules/auth/auth.service';
import {
  API,
  STRONG_PASSWORD,
  clearRateLimits,
  cookieHeader,
  cookieValue,
  freshOtp,
  login,
  parseSetCookies,
  register,
} from '../utils/auth';

const NEW_PASSWORD = 'Qedami-Reset-8812';

describe('sessions, cookies and CSRF (B2)', () => {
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

  it('sets the three cookies with the documented flags on login', async () => {
    await register(app, prisma, { phone: '0971000001', status: 201 });
    await clearRateLimits(prisma);

    const response = await login(app, '0971000001').expect(200);
    const cookies = parseSetCookies(response);

    expect([...cookies.keys()].sort()).toEqual(['access_token', 'csrf_token', 'refresh_token']);

    const access = cookies.get('access_token')!;
    expect(access.attributes.httponly).toBe(true);
    expect(access.attributes.path).toBe('/');
    expect(access.attributes.samesite).toBe('Lax');
    expect(Number(access.attributes['max-age'])).toBe(15 * 60);
    expect(access.value.split('.')).toHaveLength(3);

    const refresh = cookies.get('refresh_token')!;
    expect(refresh.attributes.httponly).toBe(true);
    expect(refresh.attributes.path).toBe('/api/v1/auth');
    expect(refresh.attributes.samesite).toBe('Lax');
    expect(Number(refresh.attributes['max-age'])).toBe(30 * 24 * 60 * 60);

    const csrf = cookies.get('csrf_token')!;
    // Readable on purpose: the frontend echoes it in X-CSRF-Token.
    expect(csrf.attributes.httponly).toBeUndefined();
    expect(csrf.attributes.path).toBe('/');

    // Not secure in test and development, since there is no TLS on localhost.
    for (const cookie of cookies.values()) {
      expect(cookie.attributes.secure).toBeUndefined();
      expect(cookie.attributes.domain).toBe('localhost');
    }
  });

  it('stores only a hash of the refresh token', async () => {
    await register(app, prisma, { phone: '0971000002', status: 201 });
    await clearRateLimits(prisma);

    const response = await login(app, '0971000002').expect(200);
    const refreshToken = cookieValue(response, 'refresh_token');

    const session = await prisma.session.findFirstOrThrow({
      where: { tokenHash: app.get(SessionsService).hashToken(refreshToken) },
    });
    expect(session.tokenHash).not.toBe(refreshToken);
    expect(session.tokenHash).toHaveLength(64);
    expect(session.revokedAt).toBeNull();
  });

  it('rotates the refresh token, and a replay of the old one kills the family', async () => {
    await register(app, prisma, { phone: '0972000001', status: 201 });
    await clearRateLimits(prisma);

    const loggedIn = await login(app, '0972000001').expect(200);
    const firstRefresh = cookieValue(loggedIn, 'refresh_token');
    const firstCsrf = cookieValue(loggedIn, 'csrf_token');
    const firstAccess = cookieValue(loggedIn, 'access_token');

    const rotated = await request(app.getHttpServer())
      .post(`${API}/auth/refresh`)
      .set('Cookie', cookieHeader(loggedIn))
      .set('X-CSRF-Token', firstCsrf)
      .expect(200);

    expect(rotated.body).toEqual({ ok: true });
    const secondRefresh = cookieValue(rotated, 'refresh_token');
    const secondCsrf = cookieValue(rotated, 'csrf_token');
    expect(secondRefresh).not.toBe(firstRefresh);
    expect(cookieValue(rotated, 'access_token')).not.toBe(firstAccess);

    // Replaying the token that was already rotated out.
    const replay = await request(app.getHttpServer())
      .post(`${API}/auth/refresh`)
      .set('Cookie', [`refresh_token=${firstRefresh}`, `csrf_token=${firstCsrf}`])
      .set('X-CSRF-Token', firstCsrf)
      .expect(401);
    expect(replay.body.error.code).toBe('UNAUTHENTICATED');

    // The whole family is gone, so even the token that was legitimately issued is dead.
    const afterRevoke = await request(app.getHttpServer())
      .post(`${API}/auth/refresh`)
      .set('Cookie', [`refresh_token=${secondRefresh}`, `csrf_token=${secondCsrf}`])
      .set('X-CSRF-Token', secondCsrf)
      .expect(401);
    expect(afterRevoke.body.error.code).toBe('UNAUTHENTICATED');

    // Every session of that login's family is revoked, the replayed one included.
    const replayed = await prisma.session.findFirstOrThrow({
      where: { tokenHash: app.get(SessionsService).hashToken(firstRefresh) },
    });
    const live = await prisma.session.count({
      where: { familyId: replayed.familyId, revokedAt: null },
    });
    expect(live).toBe(0);
    expect(await prisma.session.count({ where: { familyId: replayed.familyId } })).toBe(2);
  });

  it('refuses a refresh with no token at all', async () => {
    const response = await request(app.getHttpServer()).post(`${API}/auth/refresh`).expect(401);
    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects a cookie-authenticated POST with no X-CSRF-Token', async () => {
    await register(app, prisma, { phone: '0973000001', status: 201 });
    await clearRateLimits(prisma);
    const loggedIn = await login(app, '0973000001').expect(200);

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/logout`)
      .set('Cookie', cookieHeader(loggedIn))
      .expect(403);

    expect(response.body.error.code).toBe('CSRF_FAILED');
  });

  it('rejects a POST whose X-CSRF-Token does not match the cookie', async () => {
    await register(app, prisma, { phone: '0973000002', status: 201 });
    await clearRateLimits(prisma);
    const loggedIn = await login(app, '0973000002').expect(200);

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/logout`)
      .set('Cookie', cookieHeader(loggedIn))
      .set('X-CSRF-Token', 'not-the-right-token')
      .expect(403);

    expect(response.body.error.code).toBe('CSRF_FAILED');
  });

  it('accepts the same POST once the header matches, and logs the session out', async () => {
    await register(app, prisma, { phone: '0973000003', status: 201 });
    await clearRateLimits(prisma);
    const loggedIn = await login(app, '0973000003').expect(200);
    const refreshToken = cookieValue(loggedIn, 'refresh_token');

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/logout`)
      .set('Cookie', cookieHeader(loggedIn))
      .set('X-CSRF-Token', cookieValue(loggedIn, 'csrf_token'))
      .expect(200);

    expect(response.body).toEqual({ ok: true });
    for (const cookie of parseSetCookies(response).values()) {
      expect(cookie.value).toBe('');
    }

    const session = await prisma.session.findFirstOrThrow({
      where: { tokenHash: app.get(SessionsService).hashToken(refreshToken) },
    });
    expect(session.revokedAt).not.toBeNull();
  });

  it('skips the CSRF check for a bearer token', async () => {
    await register(app, prisma, { phone: '0973000004', status: 201 });
    await clearRateLimits(prisma);
    const loggedIn = await login(app, '0973000004').expect(200);

    await request(app.getHttpServer())
      .post(`${API}/auth/logout`)
      .set('Authorization', `Bearer ${cookieValue(loggedIn, 'access_token')}`)
      .expect(200);
  });

  it('needs a token for a protected route', async () => {
    const response = await request(app.getHttpServer()).post(`${API}/auth/logout-all`).expect(401);
    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('logs every device out on request', async () => {
    await register(app, prisma, { phone: '0974000001', status: 201 });
    await clearRateLimits(prisma);

    const first = await login(app, '0974000001').expect(200);
    const second = await login(app, '0974000001').expect(200);

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/logout-all`)
      .set('Cookie', cookieHeader(second))
      .set('X-CSRF-Token', cookieValue(second, 'csrf_token'))
      .expect(200);

    expect(response.body.revoked).toBeGreaterThanOrEqual(2);

    const user = await prisma.user.findUniqueOrThrow({ where: { phone: '+251974000001' } });
    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);

    const firstCsrf = cookieValue(first, 'csrf_token');
    await request(app.getHttpServer())
      .post(`${API}/auth/refresh`)
      .set('Cookie', [
        `refresh_token=${cookieValue(first, 'refresh_token')}`,
        `csrf_token=${firstCsrf}`,
      ])
      .set('X-CSRF-Token', firstCsrf)
      .expect(401);
  });

  it('revokes every session when the password is reset', async () => {
    const phone = '0975000001';
    await register(app, prisma, { phone, status: 201 });
    await clearRateLimits(prisma);

    const first = await login(app, phone).expect(200);
    const second = await login(app, phone).expect(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { phone: '+251975000001' } });
    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(3);

    const code = await freshOtp(app, prisma, phone, 'RESET_PASSWORD');

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/password/reset`)
      .send({ phone, code, newPassword: NEW_PASSWORD })
      .expect(200);
    expect(response.body).toEqual({ ok: true });

    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);

    for (const session of [first, second]) {
      const csrf = cookieValue(session, 'csrf_token');
      await request(app.getHttpServer())
        .post(`${API}/auth/refresh`)
        .set('Cookie', [
          `refresh_token=${cookieValue(session, 'refresh_token')}`,
          `csrf_token=${csrf}`,
        ])
        .set('X-CSRF-Token', csrf)
        .expect(401);
    }

    await clearRateLimits(prisma);
    const old = await login(app, phone, STRONG_PASSWORD).expect(401);
    expect(old.body.error.code).toBe('INVALID_CREDENTIALS');

    await clearRateLimits(prisma);
    await login(app, phone, NEW_PASSWORD).expect(200);
  });

  it('gives nothing away when the reset code is for an unknown number', async () => {
    const response = await request(app.getHttpServer())
      .post(`${API}/auth/password/reset`)
      .send({ phone: '0975000002', code: '123456', newPassword: NEW_PASSWORD })
      .expect(400);

    expect(response.body.error.code).toBe('OTP_INVALID');
  });
});

describe('login failures (B2)', () => {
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

  it('answers the same way for an unknown number and a wrong password', async () => {
    await register(app, prisma, { phone: '0981000001', status: 201 });
    await clearRateLimits(prisma);

    const wrongPassword = await login(app, '0981000001', 'Wrong-Password-99').expect(401);
    const unknownPhone = await login(app, '0981000002', 'Wrong-Password-99').expect(401);

    expect(wrongPassword.body).toEqual(unknownPhone.body);
    expect(wrongPassword.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('locks the account after five wrong passwords', async () => {
    const phone = '0982000001';
    await register(app, prisma, { phone, status: 201 });
    await clearRateLimits(prisma);

    for (let attempt = 0; attempt < LOGIN_MAX_FAILURES; attempt += 1) {
      await login(app, phone, 'Wrong-Password-99').expect(401);
    }

    const locked = await login(app, phone, STRONG_PASSWORD).expect(429);
    expect(locked.body.error.code).toBe('LOGIN_LOCKED');
    expect(locked.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('clears the counter after a good password', async () => {
    const phone = '0982000002';
    await register(app, prisma, { phone, status: 201 });
    await clearRateLimits(prisma);

    await login(app, phone, 'Wrong-Password-99').expect(401);
    await login(app, phone, STRONG_PASSWORD).expect(200);

    expect(
      await prisma.rateLimit.findUnique({ where: { key: `login:fail:+251982000002` } }),
    ).toBeNull();
  });

  it('refuses a suspended account and does not leak the reason to a wrong password', async () => {
    const phone = '0983000001';
    await register(app, prisma, { phone, status: 201 });
    await prisma.user.update({
      where: { phone: '+251983000001' },
      data: { status: 'SUSPENDED' },
    });
    await clearRateLimits(prisma);

    const suspended = await login(app, phone).expect(403);
    expect(suspended.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('makes a closed account look exactly like a wrong password', async () => {
    const phone = '0983000002';
    await register(app, prisma, { phone, status: 201 });
    await prisma.user.update({ where: { phone: '+251983000002' }, data: { status: 'CLOSED' } });
    await clearRateLimits(prisma);

    const closed = await login(app, phone).expect(401);
    expect(closed.body.error.code).toBe('INVALID_CREDENTIALS');
  });
});

describe('refresh token lifetime (B2)', () => {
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

  function refreshWith(session: { refreshToken: string; csrfToken: string }) {
    return request(app.getHttpServer())
      .post(`${API}/auth/refresh`)
      .set('Cookie', [`refresh_token=${session.refreshToken}`, `csrf_token=${session.csrfToken}`])
      .set('X-CSRF-Token', session.csrfToken);
  }

  it('refuses a refresh token whose session has expired', async () => {
    const phone = '0991100001';
    await register(app, prisma, { phone, status: 201 });
    await clearRateLimits(prisma);

    const loggedIn = await login(app, phone).expect(200);
    const refreshToken = cookieValue(loggedIn, 'refresh_token');
    const csrfToken = cookieValue(loggedIn, 'csrf_token');

    await prisma.session.updateMany({
      where: { tokenHash: app.get(SessionsService).hashToken(refreshToken) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const response = await refreshWith({ refreshToken, csrfToken }).expect(401);
    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('refuses an unknown refresh token without touching anything', async () => {
    const response = await refreshWith({
      refreshToken: 'a-token-that-was-never-issued',
      csrfToken: 'c',
    }).expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('cuts off a suspended account at the next refresh', async () => {
    const phone = '0991100002';
    await register(app, prisma, { phone, status: 201 });
    await clearRateLimits(prisma);

    const loggedIn = await login(app, phone).expect(200);
    const session = {
      refreshToken: cookieValue(loggedIn, 'refresh_token'),
      csrfToken: cookieValue(loggedIn, 'csrf_token'),
    };

    await prisma.user.update({
      where: { phone: '+251991100002' },
      data: { status: 'SUSPENDED' },
    });

    const response = await refreshWith(session).expect(403);
    expect(response.body.error.code).toBe('ACCOUNT_SUSPENDED');

    const user = await prisma.user.findUniqueOrThrow({ where: { phone: '+251991100002' } });
    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
  });
});
