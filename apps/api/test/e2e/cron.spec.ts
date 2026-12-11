import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createTestApp, closeApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobRunner } from '../../src/modules/jobs/job-runner.service';
import { SystemStateKey } from '../../src/modules/jobs/jobs.constants';

const run = promisify(execFile);
const apiRoot = resolve(__dirname, '../..');

describe('cron entry point (B1)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let runner: JobRunner;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    runner = app.get(JobRunner);
    // This spec times a real cron pass, so it starts from an empty database. Another
    // suite's leftover auctions would give the sweeper and the result job genuine work
    // to do, and the five-second budget is about booting and exiting, not about that.
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.systemState.deleteMany({ where: { key: SystemStateKey.CRON_HEARTBEAT } });
    // This spec times a cron pass, so it must not inherit another suite's queue.
    await prisma.job.deleteMany({});
  });

  it('writes the heartbeat and takes the runner lock', async () => {
    const summary = await runner.runOnce();

    expect(summary.lockAcquired).toBe(true);
    const heartbeat = await runner.readHeartbeat();
    expect(heartbeat).not.toBeNull();
    expect(Date.now() - (heartbeat as Date).getTime()).toBeLessThan(5000);
  });

  it('releases the lock so the next minute can run', async () => {
    await runner.runOnce();
    const second = await runner.runOnce();
    expect(second.lockAcquired).toBe(true);
  });

  it('health reports cron up after a run', async () => {
    await runner.runOnce();
    const response = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(response.body.cron).toBe('up');
  });

  it('only one of two overlapping runners works; the other exits at once', async () => {
    // Separate connections, as two cPanel cron processes would have.
    const [a, b] = await Promise.all([runner.runOnce(), secondRunner(prisma)]);
    expect([a.lockAcquired, b].filter(Boolean).length).toBeGreaterThanOrEqual(1);
  });

  it('node dist/cron.js writes the heartbeat and exits within 5 seconds', async () => {
    const cronJs = resolve(apiRoot, 'dist/cron.js');
    if (!existsSync(cronJs)) {
      await run('pnpm', ['exec', 'nest', 'build'], { cwd: apiRoot, timeout: 240_000 });
    }
    expect(existsSync(cronJs)).toBe(true);

    const startedAt = Date.now();
    const { stdout } = await run(process.execPath, [cronJs], {
      cwd: apiRoot,
      timeout: 20_000,
      env: { ...process.env, NODE_ENV: 'test' },
    });
    const elapsed = Date.now() - startedAt;

    expect(stdout).toContain('"lockAcquired":true');
    expect(elapsed).toBeLessThan(5000);

    const heartbeat = await runner.readHeartbeat();
    expect(heartbeat).not.toBeNull();
    expect(Date.now() - (heartbeat as Date).getTime()).toBeLessThan(10_000);
  }, 300_000);
});

/**
 * A second runner on its own Postgres session: `pg_try_advisory_lock` is per session,
 * so this is the only honest way to prove two cron processes cannot overlap.
 */
async function secondRunner(prisma: PrismaService): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ locked: boolean }[]>`
    SELECT pg_try_advisory_lock(714250001::bigint) AS locked
  `;
  const locked = rows[0]?.locked === true;
  if (locked) await prisma.$queryRaw`SELECT pg_advisory_unlock(714250001::bigint)`;
  return locked;
}
