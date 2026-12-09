import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import {
  API,
  STRONG_PASSWORD,
  birthDateAgo,
  clearRateLimits,
  freshOtp,
  lastSmsFor,
  login,
  parseSetCookies,
  register,
  requestOtp,
} from '../utils/auth';

describe('registration (B2)', () => {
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

  it('stores a local number in E.164: 0911234567 becomes +251911234567', async () => {
    const response = await register(app, prisma, { phone: '0911234567', status: 201 });

    expect(response.body.user).toMatchObject({
      phone: '+251911234567',
      fullName: 'Test Person',
      role: 'USER',
      status: 'ACTIVE',
      phoneVerified: true,
    });
    expect(response.body.user.passwordHash).toBeUndefined();
    expect(response.body.user.dateOfBirth).toBeUndefined();

    const stored = await prisma.user.findUnique({ where: { phone: '+251911234567' } });
    expect(stored).not.toBeNull();
    expect(stored?.termsVersion).toBe(process.env.TERMS_VERSION);
    expect(stored?.phoneVerifiedAt).not.toBeNull();
    expect(stored?.passwordHash.startsWith('$argon2id$')).toBe(true);
  });

  it('accepts every local spelling of the same number', async () => {
    for (const [index, spelling] of [
      '0922000001',
      '+251922000002',
      '251922000003',
      '922000004',
    ].entries()) {
      const response = await register(app, prisma, { phone: spelling, status: 201 });
      expect(response.body.user.phone).toBe(`+25192200000${index + 1}`);
    }
  });

  it('sets the three auth cookies on registration', async () => {
    const response = await register(app, prisma, { phone: '0911111111', status: 201 });
    const cookies = parseSetCookies(response);
    expect([...cookies.keys()].sort()).toEqual(['access_token', 'csrf_token', 'refresh_token']);
  });

  it('rejects someone 17 years and 364 days old with UNDER_AGE', async () => {
    const response = await register(app, prisma, {
      phone: '0933000001',
      dateOfBirth: birthDateAgo(18, 1),
      status: 400,
    });

    expect(response.body.error.code).toBe('UNDER_AGE');
    expect(response.body.error.details).toMatchObject({ minimumAge: 18, age: 17 });
    expect(await prisma.user.findUnique({ where: { phone: '+251933000001' } })).toBeNull();
  });

  it('accepts someone who turns 18 today', async () => {
    const response = await register(app, prisma, {
      phone: '0933000002',
      dateOfBirth: birthDateAgo(18),
      status: 201,
    });

    expect(response.body.user.phone).toBe('+251933000002');
  });

  it('rejects a birth date in the future and an impossible date', async () => {
    const future = await register(app, prisma, {
      phone: '0933000003',
      dateOfBirth: birthDateAgo(-1),
      status: 400,
    });
    expect(future.body.error.code).toBe('VALIDATION_FAILED');

    const impossible = await register(app, prisma, {
      phone: '0933000004',
      dateOfBirth: '2001-02-31',
      status: 400,
    });
    expect(impossible.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('tells an existing number to log in and refuses a second account', async () => {
    await register(app, prisma, { phone: '0944000001', status: 201 });

    await clearRateLimits(prisma);
    await requestOtp(app, '0944000001').expect(200);

    const sms = lastSmsFor(app, '0944000001');
    expect(sms).toMatch(/log in/i);
    expect(sms).not.toMatch(/\d{6}/);

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/register`)
      .send({
        phone: '0944000001',
        code: '123456',
        fullName: 'Impostor',
        password: STRONG_PASSWORD,
        dateOfBirth: '1995-06-20',
        acceptTerms: true,
        confirmAdult: true,
      })
      .expect(409);

    expect(response.body.error.code).toBe('PHONE_TAKEN');
    expect(await prisma.user.count({ where: { phone: '+251944000001' } })).toBe(1);
  });

  it('refuses a weak password and names every reason', async () => {
    const code = await freshOtp(app, prisma, '0955000001');

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/register`)
      .send({
        phone: '0955000001',
        code,
        fullName: 'Weak Password',
        password: 'password',
        dateOfBirth: '1995-06-20',
        acceptTerms: true,
        confirmAdult: true,
      })
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details.reasons).toContain('PASSWORD_NEEDS_DIGIT');
    expect(await prisma.user.findUnique({ where: { phone: '+251955000001' } })).toBeNull();
  });

  it('refuses one of the ten thousand most common passwords', async () => {
    const code = await freshOtp(app, prisma, '0955000002');

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/register`)
      .send({
        phone: '0955000002',
        code,
        fullName: 'Common Password',
        password: 'password1',
        dateOfBirth: '1995-06-20',
        acceptTerms: true,
        confirmAdult: true,
      })
      .expect(400);

    expect(response.body.error.details.reasons).toEqual(['PASSWORD_TOO_COMMON']);
  });

  it('refuses a number that is not an Ethiopian mobile', async () => {
    const response = await requestOtp(app, '0611234567').expect(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('requires the terms and the age confirmation', async () => {
    const code = await freshOtp(app, prisma, '0955000003');

    const response = await request(app.getHttpServer())
      .post(`${API}/auth/register`)
      .send({
        phone: '0955000003',
        code,
        fullName: 'No Terms',
        password: STRONG_PASSWORD,
        dateOfBirth: '1995-06-20',
        acceptTerms: false,
        confirmAdult: true,
      })
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('lets the new account log in straight away', async () => {
    await register(app, prisma, { phone: '0966000001', status: 201 });

    const response = await login(app, '0966000001').expect(200);
    expect(response.body.user.phone).toBe('+251966000001');
  });
});
