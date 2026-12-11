import request from 'supertest';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createTestApp, closeApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { otpCodeFor } from '../utils/auth';

const run = promisify(execFile);
const apiRoot = resolve(__dirname, '../..');

async function runSeed(): Promise<void> {
  await run('pnpm', ['exec', 'ts-node', 'prisma/seed.ts'], {
    cwd: apiRoot,
    timeout: 120_000,
    env: { ...process.env, NODE_ENV: 'test' },
  });
}

describe('seed (B1)', () => {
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

  it('creates one admin, two users and three auctions, and is idempotent', async () => {
    await runSeed();

    const afterFirst = {
      users: await prisma.user.count(),
      admins: await prisma.user.count({ where: { role: 'ADMIN' } }),
      auctions: await prisma.auction.count(),
    };

    expect(afterFirst).toEqual({ users: 3, admins: 1, auctions: 3 });

    const statuses = (await prisma.auction.findMany({ select: { status: true } }))
      .map((a) => a.status)
      .sort();
    expect(statuses).toEqual(['CLOSED', 'OPEN', 'SCHEDULED']);

    // Seeded accounts carry a real Argon2id hash and can sign in (B2).
    const admin = await prisma.user.findUniqueOrThrow({ where: { phone: '+251911000001' } });
    expect(admin.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(admin.phoneVerifiedAt).not.toBeNull();

    // The seeded account is staff, so the password alone is not a login (B12).
    const firstStep = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ phone: '+251911000001', password: 'Qedami-Dev-4417' })
      .expect(401);
    expect(firstStep.body.error.code).toBe('STAFF_OTP_REQUIRED');

    const loggedIn = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({
        phone: '+251911000001',
        password: 'Qedami-Dev-4417',
        code: otpCodeFor(app, '+251911000001'),
      })
      .expect(200);
    expect(loggedIn.body.user).toMatchObject({ role: 'ADMIN', phone: '+251911000001' });

    // Running it again must not throw and must not duplicate anything.
    await runSeed();

    expect({
      users: await prisma.user.count(),
      admins: await prisma.user.count({ where: { role: 'ADMIN' } }),
      auctions: await prisma.auction.count(),
    }).toEqual(afterFirst);
  }, 300_000);
});
