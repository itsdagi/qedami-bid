import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { API, asUser, clearRateLimits, signUp, type AuthedSession } from '../utils/auth';

describe('profile (B3)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let session: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await prisma.truncateAllTables();
    session = await signUp(app, prisma, { phone: '0931000001', fullName: 'Kebede Alemu' });
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await clearRateLimits(prisma);
  });

  describe('GET /me', () => {
    it('returns exactly the documented fields and no credentials', async () => {
      const response = await asUser(app, session, 'get', `${API}/me`).expect(200);

      expect(Object.keys(response.body).sort()).toEqual([
        'canBid',
        'canBidReason',
        'createdAt',
        'fullName',
        'id',
        'language',
        'phone',
        'phoneVerified',
        'role',
        'status',
      ]);
      expect(response.body).toMatchObject({
        id: session.userId,
        phone: '+251931000001',
        fullName: 'Kebede Alemu',
        language: 'en',
        role: 'USER',
        status: 'ACTIVE',
        phoneVerified: true,
        canBid: true,
        canBidReason: null,
      });
      expect(response.body.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it('never leaks the password hash or the date of birth', async () => {
      const response = await asUser(app, session, 'get', `${API}/me`).expect(200);

      const body = JSON.stringify(response.body);
      expect(body).not.toContain('passwordHash');
      expect(body).not.toContain('dateOfBirth');
      expect(body).not.toContain('argon2');
      // The stored row has both; the view is what drops them.
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
      expect(stored.dateOfBirth).not.toBeNull();
      expect(stored.passwordHash).toContain('$argon2id$');
    });

    it('needs a token', async () => {
      const response = await request(app.getHttpServer()).get(`${API}/me`).expect(401);

      expect(response.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('reports a suspended account rather than hiding it', async () => {
      const suspended = await signUp(app, prisma, { phone: '0931000002' });
      await prisma.user.update({
        where: { id: suspended.userId },
        data: { status: 'SUSPENDED' },
      });

      const response = await asUser(app, suspended, 'get', `${API}/me`).expect(200);
      expect(response.body).toMatchObject({
        status: 'SUSPENDED',
        canBid: false,
        canBidReason: 'ACCOUNT_SUSPENDED',
      });
    });

    it('reports an unverified phone as the reason a user cannot bid', async () => {
      const unverified = await signUp(app, prisma, { phone: '0931000003' });
      await prisma.user.update({
        where: { id: unverified.userId },
        data: { phoneVerifiedAt: null },
      });

      const response = await asUser(app, unverified, 'get', `${API}/me`).expect(200);
      expect(response.body).toMatchObject({
        phoneVerified: false,
        canBid: false,
        canBidReason: 'PHONE_NOT_VERIFIED',
      });
    });

    it('reports a running break as the reason a user cannot bid', async () => {
      const onBreak = await signUp(app, prisma, { phone: '0931000004' });
      await prisma.selfExclusion.create({
        data: {
          userId: onBreak.userId,
          type: 'BREAK',
          endsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });

      const response = await asUser(app, onBreak, 'get', `${API}/me`).expect(200);
      expect(response.body).toMatchObject({ canBid: false, canBidReason: 'SELF_EXCLUDED' });
    });
  });

  describe('PATCH /me', () => {
    it('changes the name and the language', async () => {
      const response = await asUser(app, session, 'patch', `${API}/me`, {
        fullName: 'Kebede A. Alemu',
        language: 'am',
      }).expect(200);

      expect(response.body).toMatchObject({ fullName: 'Kebede A. Alemu', language: 'am' });

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
      expect(stored.fullName).toBe('Kebede A. Alemu');
      expect(stored.language).toBe('am');

      await asUser(app, session, 'patch', `${API}/me`, {
        fullName: 'Kebede Alemu',
        language: 'en',
      }).expect(200);
    });

    it('accepts one field on its own', async () => {
      const response = await asUser(app, session, 'patch', `${API}/me`, {
        fullName: 'Kebede Alemu',
      }).expect(200);

      expect(response.body.language).toBe('en');
    });

    it('trims the name before storing it', async () => {
      const response = await asUser(app, session, 'patch', `${API}/me`, {
        fullName: '  Kebede Alemu  ',
      }).expect(200);

      expect(response.body.fullName).toBe('Kebede Alemu');
    });

    it('refuses an empty body, so a no-op cannot look like a change', async () => {
      const response = await asUser(app, session, 'patch', `${API}/me`, {}).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('refuses a name shorter than two characters', async () => {
      const response = await asUser(app, session, 'patch', `${API}/me`, { fullName: 'K' }).expect(
        400,
      );

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('refuses a language it does not speak', async () => {
      const response = await asUser(app, session, 'patch', `${API}/me`, {
        language: 'fr',
      }).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it.each(['phone', 'dateOfBirth', 'role', 'status'])(
      'refuses to edit %s here',
      async (field) => {
        const response = await asUser(app, session, 'patch', `${API}/me`, {
          [field]: field === 'dateOfBirth' ? '2000-01-01' : 'ADMIN',
        }).expect(400);

        expect(response.body.error.code).toBe('VALIDATION_FAILED');

        const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
        expect(stored.phone).toBe('+251931000001');
        expect(stored.role).toBe('USER');
      },
    );

    it('needs the CSRF header, like every other cookie-authenticated write', async () => {
      const response = await request(app.getHttpServer())
        .patch(`${API}/me`)
        .set('Cookie', session.cookies)
        .send({ fullName: 'No CSRF Here' })
        .expect(403);

      expect(response.body.error.code).toBe('CSRF_FAILED');
    });

    it('refuses to change a suspended account', async () => {
      const suspended = await signUp(app, prisma, { phone: '0931000005' });
      await prisma.user.update({
        where: { id: suspended.userId },
        data: { status: 'SUSPENDED' },
      });

      const response = await asUser(app, suspended, 'patch', `${API}/me`, {
        fullName: 'Still Trying',
      }).expect(403);

      expect(response.body.error.code).toBe('ACCOUNT_SUSPENDED');
    });
  });
});
