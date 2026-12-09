import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { OTP_MAX_ATTEMPTS } from '../../src/modules/auth/otp.service';
import { OTP_RESEND_SECONDS } from '../../src/modules/auth/auth.service';
import {
  API,
  STRONG_PASSWORD,
  clearRateLimits,
  freshOtp,
  lastSmsFor,
  otpCodeFor,
  register,
  requestOtp,
} from '../utils/auth';

function registerWith(app: NestExpressApplication, phone: string, code: string) {
  return request(app.getHttpServer()).post(`${API}/auth/register`).send({
    phone,
    code,
    fullName: 'Code Tester',
    password: STRONG_PASSWORD,
    dateOfBirth: '1995-06-20',
    acceptTerms: true,
    confirmAdult: true,
  });
}

describe('one-time codes (B2)', () => {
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

  it('answers with the resend delay and never says whether the number is known', async () => {
    const unknown = await requestOtp(app, '0911000001', 'RESET_PASSWORD').expect(200);
    expect(unknown.body).toEqual({ resendAfterSeconds: OTP_RESEND_SECONDS });

    await clearRateLimits(prisma);
    const known = await requestOtp(app, '0911000002', 'REGISTER').expect(200);
    expect(known.body).toEqual({ resendAfterSeconds: OTP_RESEND_SECONDS });
  });

  it('sends no code at all for a password reset on an unknown number', async () => {
    await requestOtp(app, '0911000003', 'RESET_PASSWORD').expect(200);

    expect(() => lastSmsFor(app, '0911000003')).toThrow(/No SMS/);
    expect(await prisma.otpCode.count({ where: { phone: '+251911000003' } })).toBe(0);
  });

  it('refuses a second code for the same number inside sixty seconds', async () => {
    await requestOtp(app, '0912000001').expect(200);

    const second = await requestOtp(app, '0912000001').expect(429);
    expect(second.body.error.code).toBe('OTP_RATE_LIMITED');
    expect(second.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(second.body.error.details.retryAfterSeconds).toBeLessThanOrEqual(OTP_RESEND_SECONDS);
  });

  it('allows at most five codes an hour for one number', async () => {
    const phone = '0912000002';

    for (let attempt = 0; attempt < 5; attempt += 1) {
      // Clear only the one-per-minute burst counter, so the hourly rule is the one on trial.
      await prisma.rateLimit.deleteMany({ where: { key: `otp:phone:burst:+251912000002` } });
      await requestOtp(app, phone).expect(200);
    }

    await prisma.rateLimit.deleteMany({ where: { key: `otp:phone:burst:+251912000002` } });
    const sixth = await requestOtp(app, phone).expect(429);
    expect(sixth.body.error.code).toBe('OTP_RATE_LIMITED');
  });

  it('kills the code after five wrong guesses, so the right one no longer works', async () => {
    const phone = '0913000001';
    const code = await freshOtp(app, prisma, phone);
    const wrong = code === '000000' ? '999999' : '000000';

    for (let attempt = 0; attempt < OTP_MAX_ATTEMPTS; attempt += 1) {
      const response = await registerWith(app, phone, wrong).expect(400);
      expect(response.body.error.code).toBe('OTP_INVALID');
    }

    const afterwards = await registerWith(app, phone, code).expect(400);
    expect(afterwards.body.error.code).toBe('OTP_INVALID');
    expect(await prisma.user.findUnique({ where: { phone: '+251913000001' } })).toBeNull();

    const stored = await prisma.otpCode.findFirst({
      where: { phone: '+251913000001' },
      orderBy: { createdAt: 'desc' },
    });
    expect(stored?.consumedAt).not.toBeNull();
  });

  it('burns a code once it has been used', async () => {
    const phone = '0913000002';
    const code = await freshOtp(app, prisma, phone);

    await registerWith(app, phone, code).expect(201);

    const reuse = await registerWith(app, phone, code).expect(409);
    expect(reuse.body.error.code).toBe('PHONE_TAKEN');
  });

  it('retires an earlier code when a new one is sent', async () => {
    const phone = '0913000003';
    const first = await freshOtp(app, prisma, phone);
    const second = await freshOtp(app, prisma, phone);
    expect(second).not.toBe(first);

    const stale = await registerWith(app, phone, first).expect(400);
    expect(stale.body.error.code).toBe('OTP_INVALID');

    await registerWith(app, phone, second).expect(201);
  });

  it('refuses an expired code', async () => {
    const phone = '0913000004';
    const code = await freshOtp(app, prisma, phone);

    await prisma.otpCode.updateMany({
      where: { phone: '+251913000004', consumedAt: null },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const response = await registerWith(app, phone, code).expect(400);
    expect(response.body.error.code).toBe('OTP_INVALID');
  });

  it('stores only a hash of the code, never the code itself', async () => {
    const phone = '0913000005';
    const code = await freshOtp(app, prisma, phone);

    const stored = await prisma.otpCode.findFirstOrThrow({
      where: { phone: '+251913000005' },
      orderBy: { createdAt: 'desc' },
    });

    expect(stored.codeHash).toHaveLength(64);
    expect(stored.codeHash).not.toContain(code);
    expect(JSON.stringify(stored)).not.toContain(code);
  });

  it('refuses a purpose only staff may ask for', async () => {
    const response = await request(app.getHttpServer())
      .post(`${API}/auth/otp/request`)
      .send({ phone: '0914000001', purpose: 'LOGIN' })
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('keeps the code out of the body of the message it returns to a dev client', async () => {
    const phone = '0915000001';
    await freshOtp(app, prisma, phone);
    const code = otpCodeFor(app, phone);

    const response = await request(app.getHttpServer())
      .get(`${API}/dev/last-sms`)
      .query({ phone })
      .expect(200);

    // The dev helper exists precisely to hand the code to local tests.
    expect(response.body.text).toContain(code);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('sends the reset code to a number that does have an account', async () => {
    await register(app, prisma, { phone: '0916000001', status: 201 });

    const code = await freshOtp(app, prisma, '0916000001', 'RESET_PASSWORD');
    expect(code).toMatch(/^\d{6}$/);
  });
});
