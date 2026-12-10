import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { SessionsService } from '../../src/modules/auth/sessions.service';
import {
  API,
  STRONG_PASSWORD,
  asUser,
  clearRateLimits,
  login,
  signIn,
  signUp,
  sessionCookie,
  type AuthedSession,
} from '../utils/auth';

const NEW_PASSWORD = 'Addis-Kebero-2291';

describe('password change (B3)', () => {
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

  /** A fresh account signed in on two devices, so revocation is observable. */
  async function twoDevices(phone: string): Promise<[AuthedSession, AuthedSession]> {
    const first = await signUp(app, prisma, { phone });
    const second = await signIn(app, first.phone);
    return [first, second];
  }

  it('refuses the wrong current password and changes nothing', async () => {
    const session = await signUp(app, prisma, { phone: '0933000001' });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });

    const response = await asUser(app, session, 'post', `${API}/me/password`, {
      currentPassword: 'not-the-password-1',
      newPassword: NEW_PASSWORD,
    }).expect(401);

    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');

    const after = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(after.passwordHash).toBe(before.passwordHash);
  });

  it('refuses a weak new password and says what is wrong', async () => {
    const session = await signUp(app, prisma, { phone: '0933000002' });

    const response = await asUser(app, session, 'post', `${API}/me/password`, {
      currentPassword: STRONG_PASSWORD,
      newPassword: 'alphabetical',
    }).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details.reasons).toContain('PASSWORD_NEEDS_DIGIT');
  });

  it('refuses one of the ten thousand most common passwords', async () => {
    const session = await signUp(app, prisma, { phone: '0933000003' });

    const response = await asUser(app, session, 'post', `${API}/me/password`, {
      currentPassword: STRONG_PASSWORD,
      newPassword: 'password1',
    }).expect(400);

    expect(response.body.error.details.reasons).toEqual(['PASSWORD_TOO_COMMON']);
  });

  it('refuses a new password that is the same as the old one', async () => {
    const session = await signUp(app, prisma, { phone: '0933000004' });

    const response = await asUser(app, session, 'post', `${API}/me/password`, {
      currentPassword: STRONG_PASSWORD,
      newPassword: STRONG_PASSWORD,
    }).expect(400);

    expect(response.body.error.details.reasons).toEqual(['PASSWORD_UNCHANGED']);
  });

  it('refuses a new password shorter than the minimum before touching Argon2', async () => {
    const session = await signUp(app, prisma, { phone: '0933000005' });

    const response = await asUser(app, session, 'post', `${API}/me/password`, {
      currentPassword: STRONG_PASSWORD,
      newPassword: 'short1',
    }).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('changes the password, keeps this session and signs the other devices out', async () => {
    const [first, second] = await twoDevices('0933000006');
    const sessions = app.get(SessionsService);

    const liveBefore = await prisma.session.count({
      where: { userId: first.userId, revokedAt: null },
    });
    expect(liveBefore).toBe(2);

    const response = await asUser(app, first, 'post', `${API}/me/password`, {
      currentPassword: STRONG_PASSWORD,
      newPassword: NEW_PASSWORD,
    }).expect(200);

    expect(response.body).toEqual({ ok: true, revokedSessions: 1 });

    // Exactly one session survives, and it is the one that made the change.
    const live = await prisma.session.findMany({
      where: { userId: first.userId, revokedAt: null },
      select: { tokenHash: true },
    });
    expect(live).toHaveLength(1);
    expect(live[0].tokenHash).toBe(sessions.hashToken(sessionCookie(first, 'refresh_token')));

    // This session still works; the other device's refresh token is dead.
    await asUser(app, first, 'get', `${API}/me`).expect(200);
    await asUser(app, second, 'post', `${API}/auth/refresh`).expect(401);
  });

  it('stores a new Argon2id hash, not the password', async () => {
    const session = await signUp(app, prisma, { phone: '0933000007' });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });

    await asUser(app, session, 'post', `${API}/me/password`, {
      currentPassword: STRONG_PASSWORD,
      newPassword: NEW_PASSWORD,
    }).expect(200);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(after.passwordHash).not.toBe(before.passwordHash);
    expect(after.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(after.passwordHash).not.toContain(NEW_PASSWORD);
  });

  it('leaves the old password unusable and the new one working', async () => {
    const session = await signUp(app, prisma, { phone: '0933000008' });

    await asUser(app, session, 'post', `${API}/me/password`, {
      currentPassword: STRONG_PASSWORD,
      newPassword: NEW_PASSWORD,
    }).expect(200);

    await clearRateLimits(prisma);
    const refused = await login(app, session.phone, STRONG_PASSWORD).expect(401);
    expect(refused.body.error.code).toBe('INVALID_CREDENTIALS');

    await clearRateLimits(prisma);
    await login(app, session.phone, NEW_PASSWORD).expect(200);
  });

  it('needs the CSRF header', async () => {
    const session = await signUp(app, prisma, { phone: '0933000009' });

    const response = await asUser(
      app,
      { ...session, csrf: 'wrong-value' },
      'post',
      `${API}/me/password`,
      {
        currentPassword: STRONG_PASSWORD,
        newPassword: NEW_PASSWORD,
      },
    ).expect(403);

    expect(response.body.error.code).toBe('CSRF_FAILED');
  });

  it('refuses a missing currentPassword rather than treating it as empty', async () => {
    const session = await signUp(app, prisma, { phone: '0933000010' });

    const response = await asUser(app, session, 'post', `${API}/me/password`, {
      newPassword: NEW_PASSWORD,
    }).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });
});
