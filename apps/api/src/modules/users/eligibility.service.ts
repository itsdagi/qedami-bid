import { Injectable } from '@nestjs/common';
import type { User } from '@prisma/client';
import { CanBidReason, ErrorCode, type Eligibility } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { Clock } from '../../common/clock';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';

/** The columns `canBid` needs; any wider select also satisfies it. */
type EligibilityFields = Pick<User, 'id' | 'status' | 'phoneVerifiedAt' | 'termsVersion'>;

const ELIGIBILITY_SELECT = {
  id: true,
  status: true,
  phoneVerifiedAt: true,
  termsVersion: true,
} as const;

/** The error code each refusal is reported with when a bid is actually attempted. */
const REASON_ERROR: Record<CanBidReason, ErrorCode> = {
  ACCOUNT_SUSPENDED: ErrorCode.ACCOUNT_SUSPENDED,
  ACCOUNT_CLOSED: ErrorCode.FORBIDDEN,
  PHONE_NOT_VERIFIED: ErrorCode.PHONE_NOT_VERIFIED,
  TERMS_UPDATE_REQUIRED: ErrorCode.TERMS_UPDATE_REQUIRED,
  SELF_EXCLUDED: ErrorCode.SELF_EXCLUDED,
};

const REASON_MESSAGE: Record<CanBidReason, string> = {
  ACCOUNT_SUSPENDED: 'This account has been suspended',
  ACCOUNT_CLOSED: 'This account is closed',
  PHONE_NOT_VERIFIED: 'Verify your phone number first',
  TERMS_UPDATE_REQUIRED: 'Please accept the updated terms to carry on bidding',
  SELF_EXCLUDED: 'You asked us to stop you from bidding',
};

/**
 * The single answer to "may this account bid right now?". One service so the profile
 * screen, the bid endpoint and the admin tools can never disagree.
 *
 * The checks run in a fixed order — account status, phone verified, terms, breaks and
 * self-exclusion — so the user is told the first thing they have to fix rather than a
 * random one. B6 calls `assertCanBid` before every bid.
 */
@Injectable()
export class EligibilityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  async canBid(userId: string): Promise<Eligibility> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: ELIGIBILITY_SELECT,
    });

    // No row behind a valid token means the account was deleted mid-session.
    if (!user) return { ok: false, reason: CanBidReason.ACCOUNT_CLOSED };

    return this.canBidFor(user);
  }

  /** Same checks for a user row already in hand, so `GET /me` needs only one query. */
  async canBidFor(user: EligibilityFields): Promise<Eligibility> {
    if (user.status === 'SUSPENDED') {
      return { ok: false, reason: CanBidReason.ACCOUNT_SUSPENDED };
    }
    if (user.status === 'CLOSED') {
      return { ok: false, reason: CanBidReason.ACCOUNT_CLOSED };
    }
    if (user.phoneVerifiedAt === null) {
      return { ok: false, reason: CanBidReason.PHONE_NOT_VERIFIED };
    }

    const currentTerms = this.config.get('TERMS_VERSION');
    if (user.termsVersion !== currentTerms) {
      return {
        ok: false,
        reason: CanBidReason.TERMS_UPDATE_REQUIRED,
        details: { acceptedVersion: user.termsVersion, currentVersion: currentTerms },
      };
    }

    const exclusion = await this.activeExclusion(user.id);
    if (exclusion) {
      return {
        ok: false,
        reason: CanBidReason.SELF_EXCLUDED,
        details: {
          type: exclusion.type,
          endsAt: exclusion.endsAt ? exclusion.endsAt.toISOString() : null,
        },
      };
    }

    return { ok: true, reason: null };
  }

  /** Throw the matching error instead of returning a verdict. */
  async assertCanBid(userId: string): Promise<void> {
    const verdict = await this.canBid(userId);
    if (verdict.ok) return;

    const reason = verdict.reason as CanBidReason;
    throw new ApiError(REASON_ERROR[reason], REASON_MESSAGE[reason], {
      reason,
      ...verdict.details,
    });
  }

  /**
   * A break with an `endsAt` in the future, or an indefinite self-exclusion. B10 adds
   * the endpoints that create these rows; the check lives here from the start so B6
   * cannot forget it.
   */
  private async activeExclusion(userId: string) {
    const now = this.clock.now();
    return this.prisma.selfExclusion.findFirst({
      where: {
        userId,
        startsAt: { lte: now },
        OR: [{ endsAt: null }, { endsAt: { gt: now } }],
      },
      orderBy: { startsAt: 'desc' },
    });
  }
}
