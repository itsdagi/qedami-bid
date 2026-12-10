import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { AuditAction } from '../../src/modules/audit';
import { createAuctionRow, createOpenAuction } from '../factories/auctions';
import { API, asUser, clearRateLimits, signUpAdmin, type AuthedSession } from '../utils/auth';

const HOUR = 60 * 60 * 1000;

describe('auction edit rules (B4)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let admin: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await prisma.truncateAllTables();
    admin = await signUpAdmin(app, prisma, '0942000001');
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await clearRateLimits(prisma);
  });

  function patch(id: string, body: Record<string, unknown>) {
    return asUser(app, admin, 'patch', `${API}/admin/auctions/${id}`, body);
  }

  describe('a draft', () => {
    it('lets anything change', async () => {
      const auction = await createAuctionRow(prisma, { status: 'DRAFT' });

      const response = await patch(auction.id, {
        entryFeeSantim: 5_000,
        minBidSantim: 100,
        maxBidSantim: 20_000,
        bidStepSantim: 100,
        maxBidsPerUser: 5,
        titleEn: 'Changed',
      }).expect(200);

      expect(response.body).toMatchObject({
        entryFeeSantim: 5_000,
        minBidSantim: 100,
        maxBidSantim: 20_000,
        bidStepSantim: 100,
        maxBidsPerUser: 5,
        titleEn: 'Changed',
      });
    });

    it('writes no audit entry, because a draft is still being written', async () => {
      const auction = await createAuctionRow(prisma, { status: 'DRAFT' });
      await patch(auction.id, { titleEn: 'Draft churn' }).expect(200);

      expect(await prisma.auditLog.count({ where: { entityId: auction.id } })).toBe(0);
    });

    it('still refuses times the database would reject', async () => {
      const auction = await createAuctionRow(prisma, { status: 'DRAFT' });

      const response = await patch(auction.id, {
        closesAt: new Date(auction.startsAt.getTime() - HOUR).toISOString(),
      }).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
      expect(response.body.error.details.fields[0].field).toBe('closesAt');
    });
  });

  describe('a scheduled auction', () => {
    it('lets anything change before it starts', async () => {
      const auction = await createAuctionRow(prisma, { status: 'SCHEDULED' });

      const response = await patch(auction.id, { entryFeeSantim: 3_000 }).expect(200);
      expect(response.body.entryFeeSantim).toBe(3_000);
    });

    it('writes an audit entry naming only the fields that moved', async () => {
      const auction = await createAuctionRow(prisma, { status: 'SCHEDULED' });

      await patch(auction.id, { entryFeeSantim: 4_000, titleEn: 'Samsung A55' }).expect(200);

      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { entityId: auction.id, action: AuditAction.AUCTION_UPDATED },
      });
      expect(entry.before).toEqual({ entryFeeSantim: 2_000 });
      expect(entry.after).toEqual({ entryFeeSantim: 4_000 });
      expect(entry.actorId).toBe(admin.userId);
    });

    it('freezes the fees once startsAt has passed, even before the sweeper runs', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'SCHEDULED',
        startsAt: new Date(Date.now() - HOUR),
        closesAt: new Date(Date.now() + HOUR),
        resultsAt: new Date(Date.now() + 2 * HOUR),
      });

      const response = await patch(auction.id, { entryFeeSantim: 3_000 }).expect(409);
      expect(response.body.error.code).toBe('AUCTION_FROZEN_FIELD');
    });
  });

  describe('an open auction', () => {
    it('returns 409 AUCTION_FROZEN_FIELD for entryFeeSantim', async () => {
      const auction = await createOpenAuction(prisma);

      const response = await patch(auction.id, { entryFeeSantim: 9_900 }).expect(409);

      expect(response.body.error.code).toBe('AUCTION_FROZEN_FIELD');
      expect(response.body.error.details).toMatchObject({
        status: 'OPEN',
        fields: ['entryFeeSantim'],
      });

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.entryFeeSantim).toBe(2_000);
    });

    it.each([
      ['deliveryFeeSantim', 1_000],
      ['minBidSantim', 50],
      ['maxBidSantim', 50_000],
      ['bidStepSantim', 10],
      ['maxBidsPerUser', 3],
      ['retailValueSantim', 1],
      ['feedbackMode', 'BLIND'],
      ['slug', 'a-new-slug'],
    ])('freezes %s as well', async (field, value) => {
      const auction = await createOpenAuction(prisma);

      const response = await patch(auction.id, { [field]: value }).expect(409);

      expect(response.body.error.code).toBe('AUCTION_FROZEN_FIELD');
      expect(response.body.error.details.fields).toEqual([field]);
    });

    it('still allows words, pictures and featured', async () => {
      const auction = await createOpenAuction(prisma);

      const response = await patch(auction.id, {
        titleEn: 'Samsung A55 (256 GB)',
        titleAm: 'ሳምሱንግ A55 (256 ጊባ)',
        descriptionEn: 'Now with the storage spelled out',
        descriptionAm: 'ማከማቻው ተገልጿል',
        images: ['auctions/202612/new-cover.jpg', 'auctions/202612/second.jpg'],
        featured: true,
      }).expect(200);

      expect(response.body).toMatchObject({
        titleEn: 'Samsung A55 (256 GB)',
        featured: true,
      });
      expect(response.body.imageUrls).toHaveLength(2);
      expect(response.body.coverImageUrl).toContain('new-cover.jpg');
    });

    it('refuses to move closesAt earlier', async () => {
      const auction = await createOpenAuction(prisma);
      const earlier = new Date(auction.closesAt.getTime() - 30 * 60 * 1000);

      const response = await patch(auction.id, { closesAt: earlier.toISOString() }).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
      expect(response.body.error.details.fields[0].field).toBe('closesAt');

      const stored = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
      expect(stored.closesAt.toISOString()).toBe(auction.closesAt.toISOString());
    });

    it('refuses to move resultsAt earlier', async () => {
      const auction = await createOpenAuction(prisma);

      const response = await patch(auction.id, {
        resultsAt: new Date(auction.resultsAt.getTime() - 30 * 60 * 1000).toISOString(),
      }).expect(400);

      expect(response.body.error.details.fields[0].field).toBe('resultsAt');
    });

    it('allows more time, and moves the jobs with it', async () => {
      const auction = await createAuctionRow(prisma, {
        status: 'OPEN',
        startsAt: new Date(Date.now() - HOUR),
        closesAt: new Date(Date.now() + HOUR),
        resultsAt: new Date(Date.now() + 2 * HOUR),
      });

      // The jobs publish would have queued.
      for (const [type, runAt] of [
        [JobType.AUCTION_CLOSE, auction.closesAt],
        [JobType.AUCTION_RESULT, auction.resultsAt],
      ] as const) {
        await prisma.job.create({
          data: {
            type,
            payload: { auctionId: auction.id },
            runAt,
            uniqueKey: uniqueKeyFor(type, auction.id),
          },
        });
      }

      const closesAt = new Date(auction.closesAt.getTime() + 24 * HOUR);
      const resultsAt = new Date(closesAt.getTime() + 30 * 60 * 1000);

      await patch(auction.id, {
        closesAt: closesAt.toISOString(),
        resultsAt: resultsAt.toISOString(),
      }).expect(200);

      const closeJob = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.AUCTION_CLOSE, auction.id) },
      });
      expect(closeJob.runAt.toISOString()).toBe(closesAt.toISOString());

      const resultJob = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.AUCTION_RESULT, auction.id) },
      });
      expect(resultJob.runAt.toISOString()).toBe(resultsAt.toISOString());
    });

    it('will not let an extension eat the settlement window', async () => {
      const auction = await createOpenAuction(prisma);

      const response = await patch(auction.id, {
        // Pushed to five minutes before results instead of the required fifteen.
        closesAt: new Date(auction.resultsAt.getTime() - 5 * 60 * 1000).toISOString(),
      }).expect(400);

      expect(response.body.error.details.fields[0].field).toBe('resultsAt');
    });

    it('accepts an unchanged field without complaining', async () => {
      const auction = await createOpenAuction(prisma);

      const response = await patch(auction.id, {
        entryFeeSantim: auction.entryFeeSantim,
        titleEn: auction.titleEn,
      }).expect(200);

      expect(response.body.entryFeeSantim).toBe(auction.entryFeeSantim);
      expect(await prisma.auditLog.count({ where: { entityId: auction.id } })).toBe(0);
    });
  });

  describe('a finished auction', () => {
    it.each(['CLOSED', 'RESULTED', 'CANCELLED', 'COMPLETED'] as const)(
      'freezes everything once it is %s',
      async (status) => {
        const auction = await createAuctionRow(prisma, { status });

        const response = await patch(auction.id, { titleEn: 'Too late' }).expect(409);

        expect(response.body.error.code).toBe('AUCTION_FROZEN_FIELD');
        expect(response.body.error.details.editable).toEqual([]);
      },
    );
  });
});
