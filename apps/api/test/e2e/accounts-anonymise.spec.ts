import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { AppConfigService } from '../../src/config';
import { createOrder } from '../factories/orders';
import { PasswordService } from '../../src/modules/auth/password.service';
import { AccountsAnonymiseJob, ANON_PHONE_PREFIX } from '../../src/modules/users/users.jobs';
import {
  API,
  STRONG_PASSWORD,
  asUser,
  clearRateLimits,
  register,
  signUp,
  type AuthedSession,
} from '../utils/auth';

/** Older than any plausible retention period, so the job must pick it up. */
const LONG_AGO = new Date('2015-01-01T00:00:00.000Z');

describe('accounts.anonymise job (B3)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let job: AccountsAnonymiseJob;
  let passwords: PasswordService;
  let retentionDays: number;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    job = app.get(AccountsAnonymiseJob);
    passwords = app.get(PasswordService);
    retentionDays = app.get(AppConfigService).get('ACCOUNT_RETENTION_DAYS');
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await clearRateLimits(prisma);
  });

  /** Close an account, then backdate it so it is past the retention period. */
  async function closedLongAgo(phone: string): Promise<AuthedSession> {
    const session = await signUp(app, prisma, { phone });
    await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);
    await prisma.$executeRaw`UPDATE "User" SET "updatedAt" = ${LONG_AGO} WHERE id = ${session.userId}::uuid`;
    return session;
  }

  it('keeps a five-year default retention period', () => {
    expect(retentionDays).toBe(1825);
  });

  it('clears the personal fields of a long-closed account', async () => {
    const session = await closedLongAgo('0936000001');

    const summary = await job.run();
    expect(summary.accounts).toBe(1);

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.fullName).toBe('Closed account');
    expect(stored.phone).toBe(`${ANON_PHONE_PREFIX}${session.userId}`);
    expect(stored.phoneVerifiedAt).toBeNull();
    expect(stored.dateOfBirth.toISOString()).toBe('1970-01-01T00:00:00.000Z');
    expect(stored.status).toBe('CLOSED');

    // The old password cannot be verified against the placeholder.
    await expect(passwords.verify(stored.passwordHash, STRONG_PASSWORD)).resolves.toBe(false);
  });

  it('frees the phone number, so the person can register again', async () => {
    await closedLongAgo('0936000002');
    await job.run();

    await register(app, prisma, { phone: '0936000002', status: 201 });

    const fresh = await prisma.user.findUniqueOrThrow({ where: { phone: '+251936000002' } });
    expect(fresh.status).toBe('ACTIVE');
    expect(fresh.fullName).toBe('Test Person');
  });

  it('deletes the sessions and codes that held an IP or a phone', async () => {
    const session = await closedLongAgo('0936000003');
    expect(await prisma.session.count({ where: { userId: session.userId } })).toBeGreaterThan(0);
    expect(await prisma.otpCode.count({ where: { phone: '+251936000003' } })).toBeGreaterThan(0);

    const summary = await job.run();

    expect(summary.sessions).toBeGreaterThan(0);
    expect(summary.otpCodes).toBeGreaterThan(0);
    expect(await prisma.session.count({ where: { userId: session.userId } })).toBe(0);
    expect(await prisma.otpCode.count({ where: { phone: '+251936000003' } })).toBe(0);
  });

  it('leaves an account that was closed recently alone', async () => {
    const session = await signUp(app, prisma, { phone: '0936000004' });
    await asUser(app, session, 'post', `${API}/me/close`, {
      password: STRONG_PASSWORD,
    }).expect(200);

    const summary = await job.run();
    expect(summary.accounts).toBe(0);

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.phone).toBe('+251936000004');
    expect(stored.fullName).toBe('Test Person');
  });

  it('leaves an open account alone however old it is', async () => {
    const session = await signUp(app, prisma, { phone: '0936000005' });
    await prisma.$executeRaw`UPDATE "User" SET "updatedAt" = ${LONG_AGO} WHERE id = ${session.userId}::uuid`;

    const summary = await job.run();
    expect(summary.accounts).toBe(0);

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } });
    expect(stored.phone).toBe('+251936000005');
    expect(stored.status).toBe('ACTIVE');
  });

  it('does not pick the same account up twice', async () => {
    await closedLongAgo('0936000006');

    expect((await job.run()).accounts).toBe(1);
    expect((await job.run()).accounts).toBe(0);
  });

  it('reports the cutoff it used', async () => {
    const summary = await job.run();
    const cutoff = Date.parse(summary.cutoff);

    const expected = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    expect(Math.abs(cutoff - expected)).toBeLessThan(10_000);
  });

  it('keeps the financial history pointing at the anonymised row', async () => {
    const session = await closedLongAgo('0936000007');
    const order = await createOrder(prisma, session.userId, 'DELIVERED');

    await job.run();

    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.userId).toBe(session.userId);
    expect(await prisma.user.count({ where: { id: session.userId } })).toBe(1);
  });
});
