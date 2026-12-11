import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import {
  JobRunner,
  JobsService,
  JobType,
  RETRY_BACKOFF_MINUTES,
  uniqueKeyFor,
} from '../../src/modules/jobs';

describe('JobsService (B4, grows in B14)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let jobs: JobsService;
  let runner: JobRunner;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    jobs = app.get(JobsService);
    runner = app.get(JobRunner);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
  });

  describe('enqueue', () => {
    it('queues a job due now by default', async () => {
      const job = await jobs.enqueue(JobType.AUCTION_OPEN, { auctionId: 'a' });

      expect(job.status).toBe('PENDING');
      expect(job.attempts).toBe(0);
      expect(job.maxAttempts).toBe(5);
      expect(Math.abs(job.runAt.getTime() - Date.now())).toBeLessThan(5_000);
    });

    it('queues two separate rows without a unique key', async () => {
      await jobs.enqueue(JobType.AUCTION_OPEN, { auctionId: 'a' });
      await jobs.enqueue(JobType.AUCTION_OPEN, { auctionId: 'a' });

      expect(await prisma.job.count()).toBe(2);
    });

    it('moves the existing row when a unique key repeats', async () => {
      const key = uniqueKeyFor(JobType.AUCTION_CLOSE, 'auction-1');
      const later = new Date(Date.now() + 60 * 60 * 1000);

      const first = await jobs.enqueue(
        JobType.AUCTION_CLOSE,
        { auctionId: 'auction-1' },
        {
          uniqueKey: key,
        },
      );
      const second = await jobs.enqueue(
        JobType.AUCTION_CLOSE,
        { auctionId: 'auction-1' },
        { runAt: later, uniqueKey: key },
      );

      expect(second.id).toBe(first.id);
      expect(second.runAt.toISOString()).toBe(later.toISOString());
      expect(await prisma.job.count()).toBe(1);
    });

    it('revives a failed job, because a reschedule is a fresh instruction', async () => {
      const key = uniqueKeyFor(JobType.AUCTION_CLOSE, 'auction-2');
      await prisma.job.create({
        data: {
          type: JobType.AUCTION_CLOSE,
          payload: { auctionId: 'auction-2' },
          runAt: new Date(),
          status: 'FAILED',
          attempts: 5,
          lastError: 'gave up',
          uniqueKey: key,
        },
      });

      const revived = await jobs.enqueue(
        JobType.AUCTION_CLOSE,
        { auctionId: 'auction-2' },
        { uniqueKey: key },
      );

      expect(revived.status).toBe('PENDING');
      expect(revived.attempts).toBe(0);
      expect(revived.lastError).toBeNull();
    });

    it('honours a custom attempt limit', async () => {
      const job = await jobs.enqueue(JobType.AUCTION_OPEN, {}, { maxAttempts: 2 });
      expect(job.maxAttempts).toBe(2);
    });
  });

  describe('cancel', () => {
    it('marks a pending job done with a reason', async () => {
      const key = uniqueKeyFor(JobType.AUCTION_OPEN, 'auction-3');
      await jobs.enqueue(JobType.AUCTION_OPEN, { auctionId: 'auction-3' }, { uniqueKey: key });

      expect(await jobs.cancel(key)).toBe(true);

      const job = await prisma.job.findUniqueOrThrow({ where: { uniqueKey: key } });
      expect(job.status).toBe('DONE');
      expect(job.lastError).toBe('cancelled');
    });

    it('says so when there was nothing to cancel', async () => {
      expect(await jobs.cancel('auction.open:never-queued')).toBe(false);
    });

    it('leaves a job that already finished alone', async () => {
      const key = uniqueKeyFor(JobType.AUCTION_OPEN, 'auction-4');
      await prisma.job.create({
        data: {
          type: JobType.AUCTION_OPEN,
          payload: {},
          runAt: new Date(),
          status: 'DONE',
          uniqueKey: key,
        },
      });

      expect(await jobs.cancel(key)).toBe(false);
      const job = await prisma.job.findUniqueOrThrow({ where: { uniqueKey: key } });
      expect(job.lastError).toBeNull();
    });
  });

  describe('the registry', () => {
    it('knows the handlers the feature modules registered at startup', () => {
      expect(jobs.registeredTypes()).toEqual(
        expect.arrayContaining([
          JobType.AUCTION_OPEN,
          JobType.AUCTION_CLOSE,
          JobType.AUCTION_RESULT,
          JobType.PAYMENT_EXPIRE,
          JobType.PAYMENT_REFUND,
        ]),
      );
    });

    it('has no handler for the sections that are not built yet', () => {
      // In the catalogue, but B11's: a job of this type waits instead of failing.
      expect(jobs.handlerFor('notification.send')).toBeUndefined();
      expect(jobs.registeredTypes()).not.toContain('notification.send');
    });

    it('lists the sweepers and reconcilers as recurring tasks', () => {
      const keys = jobs.recurringTasks().map((task) => task.key);
      expect(keys).toContain('auction.sweeper.lastRun');
      expect(keys).toContain('payments.reconcile.lastRun');
    });
  });

  describe('retries', () => {
    it('backs off one, two, five, ten then thirty minutes', () => {
      expect([1, 2, 3, 4, 5].map((attempt) => jobs.backoffMinutes(attempt))).toEqual(
        RETRY_BACKOFF_MINUTES,
      );
    });

    it('stays at the last step after that', () => {
      expect(jobs.backoffMinutes(9)).toBe(30);
    });
  });

  describe('housekeeping', () => {
    it('deletes finished jobs older than the cutoff only', async () => {
      const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      await prisma.job.create({
        data: { type: 'x', payload: {}, runAt: old, status: 'DONE', uniqueKey: 'old-done' },
      });
      await prisma.job.create({
        data: { type: 'x', payload: {}, runAt: old, status: 'FAILED', uniqueKey: 'old-failed' },
      });
      await prisma.$executeRaw`UPDATE "Job" SET "updatedAt" = ${old} WHERE "uniqueKey" IN ('old-done', 'old-failed')`;
      await jobs.enqueue('x', {}, { uniqueKey: 'fresh' });

      const deleted = await jobs.deleteFinishedBefore(
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      );

      expect(deleted).toBe(1);
      expect(await prisma.job.findUnique({ where: { uniqueKey: 'old-done' } })).toBeNull();
      // A failure stays until somebody has looked at it.
      expect(await prisma.job.findUnique({ where: { uniqueKey: 'old-failed' } })).not.toBeNull();
      expect(await prisma.job.findUnique({ where: { uniqueKey: 'fresh' } })).not.toBeNull();
    });
  });

  describe('the runner and the advisory lock', () => {
    it('writes the heartbeat and reports what it did', async () => {
      const summary = await runner.runOnce();

      expect(summary.lockAcquired).toBe(true);
      expect(await runner.readHeartbeat()).not.toBeNull();
      expect(summary.startedAt <= summary.finishedAt).toBe(true);
    });

    it('claims only jobs that are due and runnable', async () => {
      await jobs.enqueue(JobType.AUCTION_OPEN, { auctionId: 'due' });
      await jobs.enqueue(
        JobType.AUCTION_OPEN,
        { auctionId: 'later' },
        { runAt: new Date(Date.now() + 60 * 60 * 1000) },
      );
      await jobs.enqueue('notification.send', { auctionId: 'no-handler' });

      const claimed = await runner.claim(jobs.registeredTypes(), 10);

      expect(claimed).toHaveLength(1);
      expect(claimed[0].payload).toEqual({ auctionId: 'due' });
      expect(claimed[0].status).toBe('RUNNING');
      expect(claimed[0].attempts).toBe(1);
    });

    it('does not claim a row another runner already holds', async () => {
      await jobs.enqueue(JobType.AUCTION_OPEN, { auctionId: 'contested' });

      const [first, second] = await Promise.all([
        runner.claim(jobs.registeredTypes(), 10),
        runner.claim(jobs.registeredTypes(), 10),
      ]);

      expect(first.length + second.length).toBe(1);
    });
  });
});
