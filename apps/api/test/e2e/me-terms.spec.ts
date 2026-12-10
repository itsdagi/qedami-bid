import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { EligibilityService } from '../../src/modules/users/eligibility.service';
import { API, asUser, clearRateLimits, signUp, type AuthedSession } from '../utils/auth';

const CURRENT_TERMS = process.env.TERMS_VERSION ?? '';
/** Stands in for "the terms moved on while the user was away". */
const OLD_TERMS = 'terms-2024-01-01';

describe('terms acceptance (B3)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let eligibility: EligibilityService;
  let session: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    eligibility = app.get(EligibilityService);
    await prisma.truncateAllTables();
    session = await signUp(app, prisma, { phone: '0932000001' });
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await clearRateLimits(prisma);
    await prisma.user.update({
      where: { id: session.userId },
      data: { termsVersion: CURRENT_TERMS },
    });
  });

  it('records the version the server is running at registration', async () => {
    expect(CURRENT_TERMS).not.toBe('');

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.termsVersion).toBe(CURRENT_TERMS);
    expect(stored.termsAcceptedAt).not.toBeNull();
  });

  it('turns canBid false with TERMS_UPDATE_REQUIRED once the version moves on', async () => {
    await prisma.user.update({
      where: { id: session.userId },
      data: { termsVersion: OLD_TERMS },
    });

    const response = await asUser(app, session, 'get', `${API}/me`).expect(200);
    expect(response.body).toMatchObject({
      canBid: false,
      canBidReason: 'TERMS_UPDATE_REQUIRED',
    });

    await expect(eligibility.canBid(session.userId)).resolves.toEqual({
      ok: false,
      reason: 'TERMS_UPDATE_REQUIRED',
      details: { acceptedVersion: OLD_TERMS, currentVersion: CURRENT_TERMS },
    });
  });

  it('accepts the new version and lets the user bid again', async () => {
    const before = await prisma.user.update({
      where: { id: session.userId },
      data: { termsVersion: OLD_TERMS, termsAcceptedAt: new Date('2024-01-01T00:00:00.000Z') },
    });

    const response = await asUser(app, session, 'post', `${API}/me/terms/accept`).expect(200);
    expect(response.body).toMatchObject({ canBid: true, canBidReason: null });

    const after = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(after.termsVersion).toBe(CURRENT_TERMS);
    expect(after.termsAcceptedAt.getTime()).toBeGreaterThan(before.termsAcceptedAt.getTime());
  });

  it('is safe to accept twice', async () => {
    await asUser(app, session, 'post', `${API}/me/terms/accept`).expect(200);
    const second = await asUser(app, session, 'post', `${API}/me/terms/accept`).expect(200);

    expect(second.body.canBid).toBe(true);
    await expect(eligibility.canBid(session.userId)).resolves.toEqual({
      ok: true,
      reason: null,
    });
  });

  it('needs a signed-in user', async () => {
    const response = await request(app.getHttpServer()).post(`${API}/me/terms/accept`).expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('still refuses a suspended account, stale terms or not', async () => {
    const suspended = await signUp(app, prisma, { phone: '0932000002' });
    await prisma.user.update({
      where: { id: suspended.userId },
      data: { status: 'SUSPENDED', termsVersion: OLD_TERMS },
    });

    const response = await asUser(app, suspended, 'post', `${API}/me/terms/accept`).expect(403);
    expect(response.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });
});
