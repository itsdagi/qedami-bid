import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { AuctionLifecycleService } from '../../src/modules/auctions';
import { JobRunner, JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { AuditAction } from '../../src/modules/audit';
import { createAuctionRow, createOpenAuction } from '../factories/auctions';

const HOUR = 60 * 60 * 1000;

describe('auction lifecycle (B4)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let lifecycle: AuctionLifecycleService;
  let runner: JobRunner;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    lifecycle = app.get(AuctionLifecycleService);
    runner = app.get(JobRunner);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.job.deleteMany({});
    await prisma.auction.deleteMany({});
    await prisma.systemState.deleteMany({});
  });

  /** Scheduled, with `startsAt` already behind us. */
  function dueToOpen() {
    return createAuctionRow(prisma, {
      status: 'SCHEDULED',
      startsAt: new Date(Date.now() - 60_000),
      closesAt: new Date(Date.now() + 48 * HOUR),
      resultsAt: new Date(Date.now() + 49 * HOUR),
    });
  }

  describe('transitions', () => {
    it('opens a scheduled auction whose time has come', async () => {
      const auction = await dueToOpen();

      expect(await lifecycle.open(auction.id)).toBe(true);

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('OPEN');

      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: AuditAction.AUCTION_OPENED },
      });
      expect(entry.actorId).toBeNull();
      expect(entry.before).toEqual({ status: 'SCHEDULED' });
    });

    it('will not open one whose startsAt is still ahead', async () => {
      const auction = await createAuctionRow(prisma, { status: 'SCHEDULED' });

      expect(await lifecycle.open(auction.id)).toBe(false);

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('SCHEDULED');
      expect(await prisma.auditLog.count({ where: { entityId: auction.id } })).toBe(0);
    });

    it('will not open a cancelled auction', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'CANCELLED',
        startsAt: new Date(Date.now() - 60_000),
        closesAt: new Date(Date.now() + HOUR),
        resultsAt: new Date(Date.now() + 2 * HOUR),
      });

      expect(await lifecycle.open(auction.id)).toBe(false);
    });

    it('closes an open auction whose time has come', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'OPEN',
        startsAt: new Date(Date.now() - 2 * HOUR),
        closesAt: new Date(Date.now() - 60_000),
        resultsAt: new Date(Date.now() + HOUR),
      });

      expect(await lifecycle.close(auction.id)).toBe(true);

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('CLOSED');
    });

    it('will not close one that is still accepting bids', async () => {
      const auction = await createOpenAuction(prisma);

      expect(await lifecycle.close(auction.id)).toBe(false);
    });

    it('is quiet about an auction that no longer exists', async () => {
      expect(await lifecycle.open('0192f2a0-0000-7000-8000-000000000000')).toBe(false);
    });
  });

  describe('two workers at once', () => {
    it('produces one transition and one audit entry', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'OPEN',
        startsAt: new Date(Date.now() - 2 * HOUR),
        closesAt: new Date(Date.now() - 60_000),
        resultsAt: new Date(Date.now() + HOUR),
      });

      // Both "workers" run the close job at the same moment.
      const results = await Promise.all([lifecycle.close(auction.id), lifecycle.close(auction.id)]);

      expect(results.filter(Boolean)).toHaveLength(1);

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('CLOSED');

      const entries = await prisma.auditLog.findMany({
        where: { entityId: auction.id, action: AuditAction.AUCTION_CLOSED },
      });
      expect(entries).toHaveLength(1);
    });

    it('holds up under four at once, on open as well', async () => {
      const auction = await dueToOpen();

      const results = await Promise.all([
        lifecycle.open(auction.id),
        lifecycle.open(auction.id),
        lifecycle.open(auction.id),
        lifecycle.open(auction.id),
      ]);

      expect(results.filter(Boolean)).toHaveLength(1);
      expect(
        await prisma.auditLog.count({
          where: { entityId: auction.id, action: AuditAction.AUCTION_OPENED },
        }),
      ).toBe(1);
    });
  });

  describe('the job runner', () => {
    it('opens an auction from its queued job', async () => {
      const auction = await dueToOpen();
      await prisma.job.create({
        data: {
          type: JobType.AUCTION_OPEN,
          payload: { auctionId: auction.id },
          runAt: auction.startsAt,
          uniqueKey: uniqueKeyFor(JobType.AUCTION_OPEN, auction.id),
        },
      });

      const summary = await runner.runOnce();

      expect(summary.lockAcquired).toBe(true);
      expect(summary.jobsProcessed).toBe(1);
      expect(summary.jobsFailed).toBe(0);

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('OPEN');

      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.AUCTION_OPEN, auction.id) },
      });
      expect(job.status).toBe('DONE');
      expect(job.attempts).toBe(1);
    });

    it('leaves a job alone until it is due', async () => {
      const auction = await createAuctionRow(prisma, { status: 'SCHEDULED' });
      await prisma.job.create({
        data: {
          type: JobType.AUCTION_OPEN,
          payload: { auctionId: auction.id },
          runAt: auction.startsAt,
          uniqueKey: uniqueKeyFor(JobType.AUCTION_OPEN, auction.id),
        },
      });

      const summary = await runner.runOnce();

      expect(summary.jobsProcessed).toBe(0);
      const job = await prisma.job.findFirstOrThrow({ where: { type: JobType.AUCTION_OPEN } });
      expect(job.status).toBe('PENDING');
      expect(job.attempts).toBe(0);
    });

    it('retries a job with a bad payload instead of losing it', async () => {
      await prisma.job.create({
        data: {
          type: JobType.AUCTION_OPEN,
          payload: {},
          runAt: new Date(Date.now() - 1_000),
          uniqueKey: 'auction.open:broken',
        },
      });

      const summary = await runner.runOnce();

      expect(summary.jobsFailed).toBe(1);
      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: 'auction.open:broken' },
      });
      expect(job.status).toBe('PENDING');
      expect(job.attempts).toBe(1);
      expect(job.lastError).toContain('auctionId');
      // Backed off a minute rather than hammering every run.
      expect(job.runAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    });

    it('gives up after the last attempt', async () => {
      await prisma.job.create({
        data: {
          type: JobType.AUCTION_OPEN,
          payload: {},
          runAt: new Date(Date.now() - 1_000),
          attempts: 4,
          maxAttempts: 5,
          uniqueKey: 'auction.open:doomed',
        },
      });

      await runner.runOnce();

      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: 'auction.open:doomed' },
      });
      expect(job.status).toBe('FAILED');
      expect(job.attempts).toBe(5);
    });

    it('does not touch a job type nothing can run yet', async () => {
      const auction = await createAuctionRow(prisma, { status: 'CLOSED' });
      // `notification.send` is in the catalogue but belongs to B11.
      const future = 'notification.send';
      await prisma.job.create({
        data: {
          type: future,
          payload: { auctionId: auction.id },
          runAt: new Date(Date.now() - 1_000),
          uniqueKey: uniqueKeyFor(future, auction.id),
        },
      });

      const summary = await runner.runOnce();

      expect(summary.jobsProcessed).toBe(0);
      // Until that section registers a handler the row waits, attempts untouched.
      const job = await prisma.job.findFirstOrThrow({ where: { type: future } });
      expect(job.status).toBe('PENDING');
      expect(job.attempts).toBe(0);
    });

    it('hands a stuck job back to the queue', async () => {
      await prisma.job.create({
        data: {
          type: JobType.AUCTION_OPEN,
          payload: { auctionId: '0192f2a0-0000-7000-8000-000000000000' },
          runAt: new Date(Date.now() - HOUR),
          status: 'RUNNING',
          lockedAt: new Date(Date.now() - 20 * 60 * 1000),
          attempts: 1,
          uniqueKey: 'auction.open:stuck',
        },
      });

      const summary = await runner.runOnce();

      expect(summary.stuckReset).toBe(1);
      // Picked up in the same pass, found nothing to do and finished.
      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: 'auction.open:stuck' },
      });
      expect(job.status).toBe('DONE');
    });
  });

  describe('the sweeper', () => {
    it('opens an auction whose job was deleted', async () => {
      const auction = await dueToOpen();
      // The job is simply gone — deleted by hand, or lost with its runner.
      expect(await prisma.job.count()).toBe(0);

      const summary = await runner.runOnce();

      expect(summary.recurringRan).toContain('auction.sweeper.lastRun');

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('OPEN');
      expect(
        await prisma.auditLog.count({
          where: { entityId: auction.id, action: AuditAction.AUCTION_OPENED },
        }),
      ).toBe(1);
    });

    it('closes an auction whose job was deleted', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'OPEN',
        startsAt: new Date(Date.now() - 2 * HOUR),
        closesAt: new Date(Date.now() - 60_000),
        resultsAt: new Date(Date.now() + HOUR),
      });

      await lifecycle.sweep();

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('CLOSED');
    });

    it('runs every pass, not on a timer', async () => {
      await runner.runOnce();
      const second = await runner.runOnce();

      expect(second.recurringRan).toContain('auction.sweeper.lastRun');
    });

    it('re-queues a result job that went missing', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'CLOSED',
        startsAt: new Date(Date.now() - 3 * HOUR),
        closesAt: new Date(Date.now() - 2 * HOUR),
        resultsAt: new Date(Date.now() - HOUR),
      });

      const summary = await lifecycle.sweep();

      expect(summary.resultJobsRestored).toEqual([auction.id]);
      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.AUCTION_RESULT, auction.id) },
      });
      expect(job.runAt.toISOString()).toBe(auction.resultsAt.toISOString());
    });

    it('does not resurrect a result job that failed', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'CLOSED',
        startsAt: new Date(Date.now() - 3 * HOUR),
        closesAt: new Date(Date.now() - 2 * HOUR),
        resultsAt: new Date(Date.now() - HOUR),
      });
      await prisma.job.create({
        data: {
          type: JobType.AUCTION_RESULT,
          payload: { auctionId: auction.id },
          runAt: auction.resultsAt,
          status: 'FAILED',
          attempts: 5,
          lastError: 'something real',
          uniqueKey: uniqueKeyFor(JobType.AUCTION_RESULT, auction.id),
        },
      });

      const summary = await lifecycle.sweep();

      expect(summary.resultJobsRestored).toEqual([]);
      const job = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.AUCTION_RESULT, auction.id) },
      });
      expect(job.status).toBe('FAILED');
    });

    it('leaves an auction that is not due alone', async () => {
      const auction = await createAuctionRow(prisma, { status: 'SCHEDULED' });

      const summary = await lifecycle.sweep();

      expect(summary.opened).toEqual([]);
      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('SCHEDULED');
    });

    it('opens an auction whose whole window has passed, then closes it next pass', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'SCHEDULED',
        startsAt: new Date(Date.now() - 3 * HOUR),
        closesAt: new Date(Date.now() - 2 * HOUR),
        resultsAt: new Date(Date.now() - HOUR),
      });

      const first = await lifecycle.sweep();
      expect(first.opened).toEqual([auction.id]);

      const second = await lifecycle.sweep();
      expect(second.closed).toEqual([auction.id]);

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.status).toBe('CLOSED');
    });
  });
});
