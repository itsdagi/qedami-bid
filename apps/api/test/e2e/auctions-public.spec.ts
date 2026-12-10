import request from 'supertest';
import type { Auction } from '@prisma/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { LIST_CACHE_SECONDS, PublicAuctionsService } from '../../src/modules/auctions';
import { createAuctionRow } from '../factories/auctions';
import { API } from '../utils/auth';

const HOUR = 60 * 60 * 1000;

describe('public auctions (B4)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let auctions: PublicAuctionsService;

  let draft: Auction;
  let live: Auction;
  let liveLater: Auction;
  let featured: Auction;
  let upcoming: Auction;
  let ended: Auction;
  let cancelled: Auction;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    auctions = app.get(PublicAuctionsService);
    await prisma.truncateAllTables();

    draft = await createAuctionRow(prisma, { status: 'DRAFT', slug: 'secret-draft' });

    live = await createAuctionRow(prisma, {
      status: 'OPEN',
      slug: 'closing-first',
      startsAt: new Date(Date.now() - 2 * HOUR),
      closesAt: new Date(Date.now() + HOUR),
      resultsAt: new Date(Date.now() + 2 * HOUR),
    });
    liveLater = await createAuctionRow(prisma, {
      status: 'OPEN',
      slug: 'closing-second',
      startsAt: new Date(Date.now() - 2 * HOUR),
      closesAt: new Date(Date.now() + 5 * HOUR),
      resultsAt: new Date(Date.now() + 6 * HOUR),
    });
    featured = await createAuctionRow(prisma, {
      status: 'OPEN',
      slug: 'on-the-front-page',
      featured: true,
      startsAt: new Date(Date.now() - 2 * HOUR),
      closesAt: new Date(Date.now() + 3 * HOUR),
      resultsAt: new Date(Date.now() + 4 * HOUR),
    });

    upcoming = await createAuctionRow(prisma, { status: 'SCHEDULED', slug: 'starting-soon' });
    ended = await createAuctionRow(prisma, {
      status: 'RESULTED',
      slug: 'all-over',
      startsAt: new Date(Date.now() - 5 * HOUR),
      closesAt: new Date(Date.now() - 2 * HOUR),
      resultsAt: new Date(Date.now() - HOUR),
    });
    cancelled = await createAuctionRow(prisma, {
      status: 'CANCELLED',
      slug: 'called-off',
      cancelReason: 'The supplier could not deliver',
    });

    await prisma.auctionStats.create({
      data: { auctionId: live.id, totalConfirmedBids: 40, participantCount: 12 },
    });
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(() => {
    auctions.clearCache();
  });

  function list(query = ''): request.Test {
    return request(app.getHttpServer()).get(`${API}/auctions${query}`);
  }

  describe('GET /auctions', () => {
    it('needs no login', async () => {
      const response = await list().expect(200);
      expect(response.body.data).toBeInstanceOf(Array);
    });

    it('never shows a draft, on any tab', async () => {
      for (const tab of ['live', 'upcoming', 'ended']) {
        const response = await list(`?tab=${tab}&limit=100`).expect(200);
        auctions.clearCache();

        const ids = (response.body.data as { id: string }[]).map((row) => row.id);
        expect(ids).not.toContain(draft.id);
      }
    });

    it('never shows a cancelled auction in a list either', async () => {
      for (const tab of ['live', 'upcoming', 'ended']) {
        const response = await list(`?tab=${tab}&limit=100`).expect(200);
        auctions.clearCache();

        const slugs = (response.body.data as { slug: string }[]).map((row) => row.slug);
        expect(slugs).not.toContain('called-off');
      }
    });

    it('defaults to the live tab, soonest to close first', async () => {
      const response = await list('?limit=100').expect(200);

      const ids = (response.body.data as { id: string }[]).map((row) => row.id);
      expect(ids).toEqual([live.id, featured.id, liveLater.id]);
    });

    it('lists upcoming auctions by when they start', async () => {
      const response = await list('?tab=upcoming&limit=100').expect(200);

      const ids = (response.body.data as { id: string }[]).map((row) => row.id);
      expect(ids).toEqual([upcoming.id]);
    });

    it('lists ended auctions newest first', async () => {
      const response = await list('?tab=ended&limit=100').expect(200);

      const ids = (response.body.data as { id: string }[]).map((row) => row.id);
      expect(ids).toEqual([ended.id]);
    });

    it('filters to the front page', async () => {
      const response = await list('?featured=true&limit=100').expect(200);

      const ids = (response.body.data as { id: string }[]).map((row) => row.id);
      expect(ids).toEqual([featured.id]);
    });

    it('carries exactly the documented list fields', async () => {
      const response = await list('?limit=1').expect(200);

      expect(Object.keys(response.body.data[0]).sort()).toEqual(
        [
          'closesAt',
          'coverImageUrl',
          'entryFeeSantim',
          'deliveryFeeSantim',
          'featured',
          'id',
          'maxBidSantim',
          'minBidSantim',
          'participantCount',
          'resultsAt',
          'retailValueSantim',
          'slug',
          'startsAt',
          'status',
          'titleAm',
          'titleEn',
        ].sort(),
      );
    });

    it('reports the participant count from the live counters', async () => {
      const response = await list('?limit=100').expect(200);

      const rows = response.body.data as { id: string; participantCount: number }[];
      expect(rows.find((row) => row.id === live.id)?.participantCount).toBe(12);
      // An auction nobody has bid on yet has no counter row.
      expect(rows.find((row) => row.id === liveLater.id)?.participantCount).toBe(0);
    });

    it('sends a ten-second cache header', async () => {
      const response = await list().expect(200);

      expect(response.headers['cache-control']).toBe(`public, max-age=${LIST_CACHE_SECONDS}`);
    });

    it('answers a repeat from the cache, not the database', async () => {
      await list('?limit=100').expect(200);

      // Changed behind the cache's back: the next answer must still be the old one.
      await prisma.auction.update({
        where: { id: live.id },
        data: { titleEn: 'Changed underneath' },
      });

      const cachedAnswer = await list('?limit=100').expect(200);
      expect(cachedAnswer.body.data[0].titleEn).toBe('Samsung A55');

      auctions.clearCache();
      const fresh = await list('?limit=100').expect(200);
      expect(fresh.body.data[0].titleEn).toBe('Changed underneath');

      await prisma.auction.update({ where: { id: live.id }, data: { titleEn: 'Samsung A55' } });
      auctions.clearCache();
    });

    it('pages without repeating or skipping a row', async () => {
      const first = await list('?limit=2').expect(200);
      expect(first.body.data).toHaveLength(2);
      expect(first.body.meta.nextCursor).toBe(featured.id);

      const second = await list(`?limit=2&cursor=${first.body.meta.nextCursor}`).expect(200);
      expect((second.body.data as { id: string }[]).map((row) => row.id)).toEqual([liveLater.id]);
      expect(second.body.meta.nextCursor).toBeNull();
    });

    it('refuses a tab it does not have', async () => {
      const response = await list('?tab=sideways').expect(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('refuses a limit above the maximum', async () => {
      await list('?limit=500').expect(400);
    });
  });

  describe('GET /auctions/:slug', () => {
    it('returns the full auction in both languages, with server time', async () => {
      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/closing-first`)
        .expect(200);

      expect(response.body).toMatchObject({
        id: live.id,
        slug: 'closing-first',
        titleAm: 'ሳምሱንግ A55',
        titleEn: 'Samsung A55',
        descriptionAm: 'መግለጫ',
        descriptionEn: 'Description',
        status: 'OPEN',
        entryFeeSantim: 2_000,
        minBidSantim: 1,
        maxBidSantim: 10_000,
        bidStepSantim: 1,
        possibleAmountCount: 10_000,
        maxBidsPerUser: null,
        feedbackMode: 'OWN_STATUS',
        participantCount: 12,
        cancelReason: null,
      });
      expect(response.body.imageUrls[0]).toContain('auctions/202612/test.jpg');
      expect(response.body.serverTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Math.abs(Date.parse(response.body.serverTime) - Date.now())).toBeLessThan(5_000);
    });

    it('says nothing about storage keys or who created it', async () => {
      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/closing-first`)
        .expect(200);

      expect(response.body).not.toHaveProperty('images');
      expect(response.body).not.toHaveProperty('createdById');
    });

    it('shows a cancelled auction on its own URL, with the reason', async () => {
      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/called-off`)
        .expect(200);

      expect(response.body).toMatchObject({
        id: cancelled.id,
        status: 'CANCELLED',
        cancelReason: 'The supplier could not deliver',
      });
    });

    it('404s on a draft, which the public cannot know exists', async () => {
      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/secret-draft`)
        .expect(404);

      expect(response.body.error.code).toBe('NOT_FOUND');
    });

    it('404s on a slug nobody has', async () => {
      await request(app.getHttpServer()).get(`${API}/auctions/no-such-thing`).expect(404);
    });

    it('is never cached, because the countdown depends on serverTime', async () => {
      const response = await request(app.getHttpServer())
        .get(`${API}/auctions/closing-first`)
        .expect(200);

      expect(response.headers['cache-control']).toBe('no-store');
    });
  });
});
