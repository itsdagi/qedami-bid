import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { ConsoleSmsProvider } from '../../src/modules/notifications/sms/console-sms.provider';
import { OTP_RESEND_SECONDS } from '../../src/modules/auth/otp.service';
import {
  API,
  STRONG_PASSWORD,
  asUser,
  clearRateLimits,
  freshOtp,
  lastSmsFor,
  login,
  otpCodeFor,
  phoneChangeCode,
  signUp,
  type AuthedSession,
} from '../utils/auth';

describe('phone change (B3)', () => {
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

  describe('POST /me/phone/start', () => {
    it('sends a code to the new number only', async () => {
      const session = await signUp(app, prisma, { phone: '0934000001' });

      const response = await asUser(app, session, 'post', `${API}/me/phone/start`, {
        newPhone: '0934100001',
      }).expect(200);

      expect(response.body).toEqual({ resendAfterSeconds: OTP_RESEND_SECONDS });
      expect(otpCodeFor(app, '+251934100001')).toMatch(/^\d{6}$/);

      const codes = await prisma.otpCode.findMany({ where: { purpose: 'CHANGE_PHONE' } });
      expect(codes).toHaveLength(1);
      expect(codes[0].phone).toBe('+251934100001');
    });

    it('returns 409 PHONE_TAKEN for a number that already has an account', async () => {
      const taken = await signUp(app, prisma, { phone: '0934000002' });
      const session = await signUp(app, prisma, { phone: '0934000003' });

      const response = await asUser(app, session, 'post', `${API}/me/phone/start`, {
        newPhone: taken.phone,
      }).expect(409);

      expect(response.body.error.code).toBe('PHONE_TAKEN');
      // Nothing was sent and no code was issued for a number we will not move to.
      expect(
        await prisma.otpCode.count({ where: { phone: '+251934000002', purpose: 'CHANGE_PHONE' } }),
      ).toBe(0);
    });

    it('refuses the number the account already uses', async () => {
      const session = await signUp(app, prisma, { phone: '0934000004' });

      const response = await asUser(app, session, 'post', `${API}/me/phone/start`, {
        newPhone: '0934000004',
      }).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('refuses a number that is not Ethiopian', async () => {
      const session = await signUp(app, prisma, { phone: '0934000005' });

      const response = await asUser(app, session, 'post', `${API}/me/phone/start`, {
        newPhone: '+14155550123',
      }).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('throttles a second request for the same number within a minute', async () => {
      const session = await signUp(app, prisma, { phone: '0934000006' });

      await asUser(app, session, 'post', `${API}/me/phone/start`, {
        newPhone: '0934100006',
      }).expect(200);

      const second = await asUser(app, session, 'post', `${API}/me/phone/start`, {
        newPhone: '0934100006',
      }).expect(429);

      expect(second.body.error.code).toBe('OTP_RATE_LIMITED');
      expect(second.body.error.details.retryAfterSeconds).toBeLessThanOrEqual(OTP_RESEND_SECONDS);
    });

    it('needs a signed-in user', async () => {
      const response = await request(app.getHttpServer())
        .post(`${API}/me/phone/start`)
        .send({ newPhone: '0934100007' })
        .expect(401);

      expect(response.body.error.code).toBe('UNAUTHENTICATED');
    });
  });

  describe('POST /me/phone/confirm', () => {
    it('switches the number, keeps it verified and lets the user log in with it', async () => {
      const session = await signUp(app, prisma, { phone: '0934200001' });
      const newPhone = '0934300001';
      const code = await phoneChangeCode(app, prisma, session, newPhone);

      const response = await asUser(app, session, 'post', `${API}/me/phone/confirm`, {
        newPhone,
        code,
        password: STRONG_PASSWORD,
      }).expect(200);

      expect(response.body).toMatchObject({
        phone: '+251934300001',
        phoneVerified: true,
        canBid: true,
      });

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
      expect(stored.phone).toBe('+251934300001');
      expect(stored.phoneVerifiedAt).not.toBeNull();

      await clearRateLimits(prisma);
      await login(app, '+251934300001').expect(200);
      await clearRateLimits(prisma);
      const oldNumber = await login(app, '+251934200001').expect(401);
      expect(oldNumber.body.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('burns the code, so the same one cannot move the number twice', async () => {
      const session = await signUp(app, prisma, { phone: '0934200002' });
      const code = await phoneChangeCode(app, prisma, session, '0934300002');

      await asUser(app, session, 'post', `${API}/me/phone/confirm`, {
        newPhone: '0934300002',
        code,
        password: STRONG_PASSWORD,
      }).expect(200);

      const again = await asUser(app, session, 'post', `${API}/me/phone/confirm`, {
        newPhone: '0934300002',
        code,
        password: STRONG_PASSWORD,
      }).expect(400);

      // The number is already theirs, so it never reaches the code check.
      expect(again.body.error.code).toBe('VALIDATION_FAILED');

      const consumed = await prisma.otpCode.findFirstOrThrow({
        where: { phone: '+251934300002', purpose: 'CHANGE_PHONE' },
      });
      expect(consumed.consumedAt).not.toBeNull();
    });

    it('refuses a wrong code and leaves the number alone', async () => {
      const session = await signUp(app, prisma, { phone: '0934200003' });
      await phoneChangeCode(app, prisma, session, '0934300003');

      const response = await asUser(app, session, 'post', `${API}/me/phone/confirm`, {
        newPhone: '0934300003',
        code: '000000',
        password: STRONG_PASSWORD,
      }).expect(400);

      expect(response.body.error.code).toBe('OTP_INVALID');

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
      expect(stored.phone).toBe('+251934200003');
    });

    it('refuses the wrong password even with a valid code', async () => {
      const session = await signUp(app, prisma, { phone: '0934200004' });
      const code = await phoneChangeCode(app, prisma, session, '0934300004');

      const response = await asUser(app, session, 'post', `${API}/me/phone/confirm`, {
        newPhone: '0934300004',
        code,
        password: 'not-the-password-1',
      }).expect(401);

      expect(response.body.error.code).toBe('INVALID_CREDENTIALS');

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
      expect(stored.phone).toBe('+251934200004');
      // The code survives a wrong password, so the user can simply try again.
      const untouched = await prisma.otpCode.findFirstOrThrow({
        where: { phone: '+251934300004', purpose: 'CHANGE_PHONE' },
      });
      expect(untouched.consumedAt).toBeNull();
    });

    it('returns 409 PHONE_TAKEN when the number was claimed after the code was sent', async () => {
      const session = await signUp(app, prisma, { phone: '0934200005' });
      const newPhone = '0934300005';
      const code = await phoneChangeCode(app, prisma, session, newPhone);

      // Someone else registers that number while the user is typing the code.
      await signUp(app, prisma, { phone: newPhone });

      const response = await asUser(app, session, 'post', `${API}/me/phone/confirm`, {
        newPhone,
        code,
        password: STRONG_PASSWORD,
      }).expect(409);

      expect(response.body.error.code).toBe('PHONE_TAKEN');

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
      expect(stored.phone).toBe('+251934200005');
    });

    it('will not accept a registration code in place of a phone-change code', async () => {
      const session = await signUp(app, prisma, { phone: '0934200006' });
      const newPhone = '0934300006';
      // A REGISTER code for the same number: right digits, wrong purpose.
      const registerCode = await freshOtp(app, prisma, newPhone, 'REGISTER');

      const response = await asUser(app, session, 'post', `${API}/me/phone/confirm`, {
        newPhone,
        code: registerCode,
        password: STRONG_PASSWORD,
      }).expect(400);

      expect(response.body.error.code).toBe('OTP_INVALID');
    });

    it('tells the number being left behind, and sends no code to it', async () => {
      const session = await signUp(app, prisma, { phone: '0934200007' });
      const newPhone = '0934300007';
      const code = await phoneChangeCode(app, prisma, session, newPhone);

      // Forget the registration messages, so what follows is only about the change.
      app.get(ConsoleSmsProvider).clear();

      await asUser(app, session, 'post', `${API}/me/phone/confirm`, {
        newPhone,
        code,
        password: STRONG_PASSWORD,
      }).expect(200);

      // B11's security notice goes to the number we are leaving: a hijacked account
      // still raises the alarm somewhere its owner can see. It carries the new number
      // and no code — the code only ever went to the number being proved.
      const notice = lastSmsFor(app, '+251934200007');
      expect(notice).toContain('+251934300007');
      expect(notice).not.toMatch(/\b\d{6}\b/);

      // Nothing further to the new number; its code was the whole conversation.
      expect(() => lastSmsFor(app, '+251934300007')).toThrow(/No SMS/);
    });

    it('needs the CSRF header', async () => {
      const session = await signUp(app, prisma, { phone: '0934200008' });
      const code = await phoneChangeCode(app, prisma, session, '0934300008');

      const response = await asUser(
        app,
        { ...session, csrf: '' },
        'post',
        `${API}/me/phone/confirm`,
        { newPhone: '0934300008', code, password: STRONG_PASSWORD },
      ).expect(403);

      expect(response.body.error.code).toBe('CSRF_FAILED');
    });
  });
});
