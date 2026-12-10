import type { SelfExclusion, User } from '@prisma/client';
import { CanBidReason } from '@qedami/shared';
import { FixedClock } from '../../common/clock';
import { ApiError } from '../../common/errors/api-error';
import type { AppConfigService } from '../../config';
import type { PrismaService } from '../../infra/prisma.service';
import { EligibilityService } from './eligibility.service';

const NOW = new Date('2026-12-10T08:00:00.000Z');
const CURRENT_TERMS = '2026-01-01';

type Overrides = Partial<Pick<User, 'id' | 'status' | 'phoneVerifiedAt' | 'termsVersion'>>;

function userRow(overrides: Overrides = {}) {
  return {
    id: 'user-1',
    status: 'ACTIVE' as const,
    phoneVerifiedAt: new Date('2026-11-01T00:00:00.000Z'),
    termsVersion: CURRENT_TERMS,
    ...overrides,
  };
}

function build(
  options: { user?: Overrides | null; exclusion?: Partial<SelfExclusion> | null } = {},
) {
  const clock = new FixedClock(NOW);

  const prisma = {
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue(options.user === null ? null : userRow(options.user ?? {})),
    },
    selfExclusion: {
      findFirst: jest.fn().mockImplementation(() => {
        if (!options.exclusion) return Promise.resolve(null);
        return Promise.resolve({
          id: 'exclusion-1',
          userId: 'user-1',
          type: 'BREAK',
          startsAt: new Date('2026-12-01T00:00:00.000Z'),
          endsAt: new Date('2026-12-31T00:00:00.000Z'),
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          ...options.exclusion,
        });
      }),
    },
  } as unknown as PrismaService;

  const config = { get: () => CURRENT_TERMS } as unknown as AppConfigService;

  return { service: new EligibilityService(prisma, config, clock), prisma };
}

describe('EligibilityService', () => {
  it('lets an active, verified user with current terms bid', async () => {
    const { service } = build();

    await expect(service.canBid('user-1')).resolves.toEqual({ ok: true, reason: null });
  });

  it('refuses a suspended account', async () => {
    const { service } = build({ user: { status: 'SUSPENDED' } });

    await expect(service.canBid('user-1')).resolves.toEqual({
      ok: false,
      reason: CanBidReason.ACCOUNT_SUSPENDED,
    });
  });

  it('refuses a closed account', async () => {
    const { service } = build({ user: { status: 'CLOSED' } });

    await expect(service.canBid('user-1')).resolves.toEqual({
      ok: false,
      reason: CanBidReason.ACCOUNT_CLOSED,
    });
  });

  it('refuses an unverified phone', async () => {
    const { service } = build({ user: { phoneVerifiedAt: null } });

    await expect(service.canBid('user-1')).resolves.toEqual({
      ok: false,
      reason: CanBidReason.PHONE_NOT_VERIFIED,
    });
  });

  it('refuses stale terms and says which version is current', async () => {
    const { service } = build({ user: { termsVersion: '2025-06-01' } });

    await expect(service.canBid('user-1')).resolves.toEqual({
      ok: false,
      reason: CanBidReason.TERMS_UPDATE_REQUIRED,
      details: { acceptedVersion: '2025-06-01', currentVersion: CURRENT_TERMS },
    });
  });

  it('refuses a user on a break and says when it ends', async () => {
    const { service } = build({ exclusion: { type: 'BREAK' } });

    await expect(service.canBid('user-1')).resolves.toEqual({
      ok: false,
      reason: CanBidReason.SELF_EXCLUDED,
      details: { type: 'BREAK', endsAt: '2026-12-31T00:00:00.000Z' },
    });
  });

  it('reports an indefinite self-exclusion with no end date', async () => {
    const { service } = build({ exclusion: { type: 'SELF_EXCLUSION', endsAt: null } });

    await expect(service.canBid('user-1')).resolves.toEqual({
      ok: false,
      reason: CanBidReason.SELF_EXCLUDED,
      details: { type: 'SELF_EXCLUSION', endsAt: null },
    });
  });

  it('only counts exclusions that are live now', async () => {
    const { service, prisma } = build();
    await service.canBid('user-1');

    // Postgres does the filtering, so assert the window the query asks for.
    const where = (prisma.selfExclusion.findFirst as jest.Mock).mock.calls[0][0].where;
    expect(where).toEqual({
      userId: 'user-1',
      startsAt: { lte: NOW },
      OR: [{ endsAt: null }, { endsAt: { gt: NOW } }],
    });
  });

  it('reports the first problem in the documented order, not a random one', async () => {
    const { service } = build({
      user: { status: 'SUSPENDED', phoneVerifiedAt: null, termsVersion: 'old' },
      exclusion: { type: 'SELF_EXCLUSION' },
    });

    await expect(service.canBid('user-1')).resolves.toMatchObject({
      reason: CanBidReason.ACCOUNT_SUSPENDED,
    });
  });

  it('treats a token with no user behind it as a closed account', async () => {
    const { service } = build({ user: null });

    await expect(service.canBid('ghost')).resolves.toEqual({
      ok: false,
      reason: CanBidReason.ACCOUNT_CLOSED,
    });
  });

  it('skips the database when the row is already in hand', async () => {
    const { service, prisma } = build();

    await expect(service.canBidFor(userRow())).resolves.toEqual({ ok: true, reason: null });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  describe('assertCanBid', () => {
    it('stays quiet when the user may bid', async () => {
      const { service } = build();

      await expect(service.assertCanBid('user-1')).resolves.toBeUndefined();
    });

    it.each([
      ['SUSPENDED' as const, 'ACCOUNT_SUSPENDED', 403],
      ['CLOSED' as const, 'FORBIDDEN', 403],
    ])('maps a %s account to %s', async (status, code, httpStatus) => {
      const { service } = build({ user: { status } });

      const error = await service.assertCanBid('user-1').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe(code);
      expect((error as ApiError).getStatus()).toBe(httpStatus);
    });

    it('throws PHONE_NOT_VERIFIED with the reason in the details', async () => {
      const { service } = build({ user: { phoneVerifiedAt: null } });

      const error = (await service.assertCanBid('user-1').catch((e: unknown) => e)) as ApiError;
      expect(error.code).toBe('PHONE_NOT_VERIFIED');
      expect(error.details).toEqual({ reason: CanBidReason.PHONE_NOT_VERIFIED });
    });

    it('throws TERMS_UPDATE_REQUIRED and passes the versions through', async () => {
      const { service } = build({ user: { termsVersion: '2025-06-01' } });

      const error = (await service.assertCanBid('user-1').catch((e: unknown) => e)) as ApiError;
      expect(error.code).toBe('TERMS_UPDATE_REQUIRED');
      expect(error.getStatus()).toBe(403);
      expect(error.details).toEqual({
        reason: CanBidReason.TERMS_UPDATE_REQUIRED,
        acceptedVersion: '2025-06-01',
        currentVersion: CURRENT_TERMS,
      });
    });

    it('throws SELF_EXCLUDED while a break is running', async () => {
      const { service } = build({ exclusion: { type: 'BREAK' } });

      const error = (await service.assertCanBid('user-1').catch((e: unknown) => e)) as ApiError;
      expect(error.code).toBe('SELF_EXCLUDED');
      expect(error.getStatus()).toBe(403);
    });
  });
});
