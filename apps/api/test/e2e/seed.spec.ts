import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createTestApp, closeApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';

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

    // Running it again must not throw and must not duplicate anything.
    await runSeed();

    expect({
      users: await prisma.user.count(),
      admins: await prisma.user.count({ where: { role: 'ADMIN' } }),
      auctions: await prisma.auction.count(),
    }).toEqual(afterFirst);
  }, 300_000);
});
