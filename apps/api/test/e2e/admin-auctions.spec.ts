import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobType, uniqueKeyFor } from '../../src/modules/jobs';
import { AuditAction } from '../../src/modules/audit';
import {
  API,
  asUser,
  clearRateLimits,
  signUp,
  signUpAdmin,
  type AuthedSession,
} from '../utils/auth';

const HOUR = 60 * 60 * 1000;

/** A draft body that passes every publish check. */
function draftBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const startsAt = new Date(Date.now() + 2 * HOUR);
  const closesAt = new Date(startsAt.getTime() + 48 * HOUR);

  return {
    titleAm: 'ሳምሱንግ A55',
    titleEn: 'Samsung A55',
    descriptionAm: 'የሞባይል መግለጫ',
    descriptionEn: 'A phone',
    images: ['auctions/202612/cover.jpg'],
    retailValueSantim: 2_500_000,
    minBidSantim: 1,
    maxBidSantim: 10_000,
    bidStepSantim: 1,
    entryFeeSantim: 2_000,
    deliveryFeeSantim: 15_000,
    startsAt: startsAt.toISOString(),
    closesAt: closesAt.toISOString(),
    resultsAt: new Date(closesAt.getTime() + 30 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

describe('admin auctions (B4)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let admin: AuthedSession;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await prisma.truncateAllTables();
    admin = await signUpAdmin(app, prisma, '0941000001');
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await clearRateLimits(prisma);
  });

  async function createDraft(overrides: Record<string, unknown> = {}) {
    const response = await asUser(
      app,
      admin,
      'post',
      `${API}/admin/auctions`,
      draftBody(overrides),
    ).expect(201);
    return response.body as Record<string, never>;
  }

  describe('access', () => {
    it('refuses an anonymous caller', async () => {
      const response = await request(app.getHttpServer())
        .post(`${API}/admin/auctions`)
        .send(draftBody())
        .expect(401);

      expect(response.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('refuses an ordinary user', async () => {
      const user = await signUp(app, prisma, { phone: '0941000002' });

      const response = await asUser(app, user, 'post', `${API}/admin/auctions`, draftBody()).expect(
        403,
      );

      expect(response.body.error.code).toBe('FORBIDDEN');
      expect(await prisma.auction.count({ where: { createdById: user.userId } })).toBe(0);
    });

    it('refuses support staff, who may read but not create auctions', async () => {
      const support = await signUp(app, prisma, { phone: '0941000003' });
      await prisma.user.update({ where: { id: support.userId }, data: { role: 'SUPPORT' } });
      await clearRateLimits(prisma);
      const { signIn } = await import('../utils/auth');
      const session = await signIn(app, support.phone);

      await asUser(app, session, 'get', `${API}/admin/auctions`).expect(403);
    });
  });

  describe('POST /admin/auctions', () => {
    it('creates a draft and writes an audit entry', async () => {
      const body = await createDraft();

      expect(body).toMatchObject({
        status: 'DRAFT',
        slug: expect.stringMatching(/^samsung-a55/) as unknown as string,
        titleEn: 'Samsung A55',
        entryFeeSantim: 2_000,
        deliveryFeeSantim: 15_000,
        featured: false,
        feedbackMode: 'OWN_STATUS',
        possibleAmountCount: 10_000,
        maxBidsPerUser: null,
        createdById: admin.userId,
      });
      expect(body.coverImageUrl).toContain('auctions/202612/cover.jpg');

      const entries = await prisma.auditLog.findMany({
        where: { entityType: 'Auction', entityId: body.id as unknown as string },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0].action).toBe(AuditAction.AUCTION_CREATED);
      expect(entries[0].actorId).toBe(admin.userId);
    });

    it('derives a unique slug when the obvious one is taken', async () => {
      const first = await createDraft({ titleEn: 'Nokia 3310 Reissue' });
      const second = await createDraft({ titleEn: 'Nokia 3310 Reissue' });

      expect(first.slug).toBe('nokia-3310-reissue' as never);
      expect(second.slug).toMatch(/^nokia-3310-reissue-[0-9a-f]{6}$/);
    });

    it('refuses a slug that is already in use', async () => {
      await createDraft({ slug: 'taken-slug' });

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions`,
        draftBody({ slug: 'taken-slug' }),
      ).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
      expect(response.body.error.details.fields[0].field).toBe('slug');
    });

    it.each([
      ['closesAt before startsAt', { closesAt: new Date(Date.now() + HOUR).toISOString() }],
      ['maxBid below minBid', { minBidSantim: 500, maxBidSantim: 400 }],
    ])('refuses %s, which the database would reject anyway', async (_label, overrides) => {
      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions`,
        draftBody(overrides),
      ).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('refuses an unknown field', async () => {
      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions`,
        draftBody({ status: 'OPEN' }),
      ).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('needs the CSRF header', async () => {
      const response = await request(app.getHttpServer())
        .post(`${API}/admin/auctions`)
        .set('Cookie', admin.cookies)
        .send(draftBody())
        .expect(403);

      expect(response.body.error.code).toBe('CSRF_FAILED');
    });
  });

  describe('POST /admin/auctions/:id/publish', () => {
    it('refuses a settlement window of only 5 minutes and names resultsAt', async () => {
      const startsAt = new Date(Date.now() + 2 * HOUR);
      const closesAt = new Date(startsAt.getTime() + 48 * HOUR);
      const draft = await createDraft({
        startsAt: startsAt.toISOString(),
        closesAt: closesAt.toISOString(),
        resultsAt: new Date(closesAt.getTime() + 5 * 60 * 1000).toISOString(),
      });

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${draft.id}/publish`,
      ).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
      expect(response.body.error.details.fields).toEqual([
        {
          field: 'resultsAt',
          constraints: ['resultsAt must be at least 15 minutes after closesAt'],
        },
      ]);

      const stored = await prisma.auction.findUniqueOrThrow({
        where: { id: draft.id as unknown as string },
      });
      expect(stored.status).toBe('DRAFT');
    });

    it('refuses a draft with no image and lists every fault at once', async () => {
      const draft = await createDraft({ images: [], entryFeeSantim: 50 });

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${draft.id}/publish`,
      ).expect(400);

      expect(response.body.error.details.fields.map((f: { field: string }) => f.field)).toEqual([
        'images',
        'entryFeeSantim',
      ]);
    });

    it('refuses a draft starting in three minutes', async () => {
      const startsAt = new Date(Date.now() + 3 * 60 * 1000);
      const draft = await createDraft({
        startsAt: startsAt.toISOString(),
        closesAt: new Date(startsAt.getTime() + 2 * HOUR).toISOString(),
        resultsAt: new Date(startsAt.getTime() + 3 * HOUR).toISOString(),
      });

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${draft.id}/publish`,
      ).expect(400);

      expect(response.body.error.details.fields[0].field).toBe('startsAt');
    });

    it('schedules the auction and queues its three lifecycle jobs', async () => {
      const draft = await createDraft();

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${draft.id}/publish`,
      ).expect(200);

      expect(response.body.status).toBe('SCHEDULED');

      const id = draft.id as unknown as string;
      for (const type of [JobType.AUCTION_OPEN, JobType.AUCTION_CLOSE, JobType.AUCTION_RESULT]) {
        const job = await prisma.job.findUniqueOrThrow({
          where: { uniqueKey: uniqueKeyFor(type, id) },
        });
        expect(job.status).toBe('PENDING');
        expect(job.payload).toEqual({ auctionId: id });
      }

      const open = await prisma.job.findUniqueOrThrow({
        where: { uniqueKey: uniqueKeyFor(JobType.AUCTION_OPEN, id) },
      });
      const stored = await prisma.auction.findUniqueOrThrow({ where: { id } });
      expect(open.runAt.toISOString()).toBe(stored.startsAt.toISOString());

      const audit = await prisma.auditLog.findMany({
        where: { entityId: id, action: AuditAction.AUCTION_PUBLISHED },
      });
      expect(audit).toHaveLength(1);
    });

    it('refuses to publish twice', async () => {
      const draft = await createDraft();
      await asUser(app, admin, 'post', `${API}/admin/auctions/${draft.id}/publish`).expect(200);

      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/${draft.id}/publish`,
      ).expect(409);

      expect(response.body.error.code).toBe('AUCTION_NOT_OPEN');
    });

    it('404s for an auction that does not exist', async () => {
      const response = await asUser(
        app,
        admin,
        'post',
        `${API}/admin/auctions/0192f2a0-0000-7000-8000-000000000000/publish`,
      ).expect(404);

      expect(response.body.error.code).toBe('NOT_FOUND');
    });

    it('400s for an id that is not a uuid', async () => {
      await asUser(app, admin, 'get', `${API}/admin/auctions/not-a-uuid`).expect(400);
    });
  });

  describe('GET /admin/auctions', () => {
    it('lists drafts too, newest first, with storage keys', async () => {
      const response = await asUser(app, admin, 'get', `${API}/admin/auctions?limit=5`).expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      expect(response.body.meta).toHaveProperty('nextCursor');
      expect(response.body.data[0]).toHaveProperty('images');
      expect(response.body.data.some((row: { status: string }) => row.status === 'DRAFT')).toBe(
        true,
      );
    });

    it('filters by status', async () => {
      const response = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/auctions?status=SCHEDULED`,
      ).expect(200);

      for (const row of response.body.data as { status: string }[]) {
        expect(row.status).toBe('SCHEDULED');
      }
    });

    it('pages with a cursor without repeating a row', async () => {
      const first = await asUser(app, admin, 'get', `${API}/admin/auctions?limit=2`).expect(200);
      expect(first.body.meta.nextCursor).not.toBeNull();

      const second = await asUser(
        app,
        admin,
        'get',
        `${API}/admin/auctions?limit=2&cursor=${first.body.meta.nextCursor}`,
      ).expect(200);

      const firstIds = (first.body.data as { id: string }[]).map((row) => row.id);
      const secondIds = (second.body.data as { id: string }[]).map((row) => row.id);
      expect(secondIds.filter((id) => firstIds.includes(id))).toEqual([]);
    });
  });

  describe('POST /admin/uploads/presign', () => {
    it('returns a key and an upload target for a JPEG', async () => {
      const response = await asUser(app, admin, 'post', `${API}/admin/uploads/presign`, {
        contentType: 'image/jpeg',
        size: 1_200_000,
      }).expect(200);

      expect(response.body.key).toMatch(/^auctions\/\d{6}\/[0-9a-f-]{36}\.jpg$/);
      expect(response.body.publicUrl).toContain(response.body.key);
      expect(response.body.expiresInSeconds).toBe(900);
    });

    it('refuses a PDF', async () => {
      const response = await asUser(app, admin, 'post', `${API}/admin/uploads/presign`, {
        contentType: 'application/pdf',
        size: 1_000,
      }).expect(400);

      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('refuses anything over 5 MB', async () => {
      await asUser(app, admin, 'post', `${API}/admin/uploads/presign`, {
        contentType: 'image/png',
        size: 5 * 1024 * 1024 + 1,
      }).expect(400);
    });

    it('refuses an ordinary user', async () => {
      const user = await signUp(app, prisma, { phone: '0941000004' });

      await asUser(app, user, 'post', `${API}/admin/uploads/presign`, {
        contentType: 'image/png',
        size: 1_000,
      }).expect(403);
    });
  });
});
