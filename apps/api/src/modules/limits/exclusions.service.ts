import { Injectable, Logger } from '@nestjs/common';
import type { SelfExclusion } from '@prisma/client';
import { ErrorCode, ExclusionType, maskPhone } from '@qedami/shared';
import { Clock } from '../../common/clock';
import { ApiError } from '../../common/errors/api-error';
import { activeExclusionWhere } from '../../common/exclusion-window';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { PasswordService } from '../auth/password.service';
import { SessionsService } from '../auth/sessions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { exclusionData } from '../notifications/templates';

/** The break lengths a user may choose, in days. */
export const BREAK_DAYS = [1, 7, 30, 90] as const;
export type BreakDays = (typeof BREAK_DAYS)[number];

/** The self-exclusion lengths a user may choose, in months. `null` is indefinite. */
export const EXCLUSION_MONTHS = [6, 12] as const;
export type ExclusionMonths = (typeof EXCLUSION_MONTHS)[number];

/** Support may lift an indefinite self-exclusion only after this long. */
export const MIN_EXCLUSION_MONTHS_BEFORE_LIFT = 6;

export interface ExclusionView {
  type: ExclusionType;
  startsAt: string;
  /** Null for an indefinite self-exclusion. */
  endsAt: string | null;
}

/**
 * Breaks and self-exclusion. A user can always stop themselves; nothing here lets them
 * start again sooner than they said.
 *
 * There is deliberately no endpoint that shortens or cancels either one. An indefinite
 * self-exclusion can be lifted only by support, only after six months, and only with an
 * audit entry — `lift` carries that rule, and B12 wires the route to it.
 */
@Injectable()
export class ExclusionsService {
  private readonly logger = new Logger(ExclusionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionsService,
    private readonly passwords: PasswordService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  /** The exclusion in force right now, if any. */
  async active(userId: string): Promise<SelfExclusion | null> {
    const now = this.clock.now();

    return this.prisma.selfExclusion.findFirst({
      where: activeExclusionWhere(userId, now),
      orderBy: { startsAt: 'desc' },
    });
  }

  /** A short break. Over in a day, a week, a month or three. */
  async startBreak(userId: string, days: BreakDays): Promise<ExclusionView> {
    const now = this.clock.now();
    const endsAt = this.clock.plusDays(days, now);

    await this.assertNotShortening(userId, endsAt);
    const created = await this.create(userId, ExclusionType.BREAK, now, endsAt);

    this.logger.log(`A ${days}-day break starts now for one account`);
    return toExclusionView(created);
  }

  /**
   * Self-exclusion: six months, a year, or for good. Takes the password, because it
   * cannot be undone and nobody should be able to do it to somebody else's account
   * from a borrowed phone.
   */
  async selfExclude(
    userId: string,
    sessionId: string,
    months: ExclusionMonths | null,
    password: string,
  ): Promise<ExclusionView> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, phone: true, passwordHash: true, language: true },
    });

    if (!(await this.passwords.verify(user.passwordHash, password))) {
      throw new ApiError(ErrorCode.INVALID_CREDENTIALS, 'That password does not match');
    }

    const now = this.clock.now();
    const endsAt = months === null ? null : this.clock.plusDays(months * 30, now);

    await this.assertNotShortening(userId, endsAt);
    const created = await this.create(userId, ExclusionType.SELF_EXCLUSION, now, endsAt);

    // Every other device is signed out; the one they are holding stays.
    const revoked = await this.sessions.revokeAllForUser(userId, sessionId);

    // Queued, not sent here: the exclusion stands whether or not a gateway is up.
    await this.notifications
      .notify(userId, 'SELF_EXCLUSION_STARTED', exclusionData(endsAt))
      .catch((error: unknown) => {
        this.logger.error({ err: error }, 'Could not queue the self-exclusion confirmation');
      });

    this.logger.log(
      `Self-exclusion recorded for ${maskPhone(user.phone)}` +
        `${months === null ? ' (indefinite)' : ` for ${months} months`}; ${revoked} sessions revoked`,
    );

    return toExclusionView(created);
  }

  /**
   * Support lifting an indefinite self-exclusion, at the user's written request and no
   * sooner than six months in. B12 adds the endpoint; the rule lives here, where the
   * rest of the exclusion rules are.
   */
  async lift(userId: string, actorId: string, reason: string): Promise<void> {
    const exclusion = await this.active(userId);
    if (!exclusion || exclusion.type !== ExclusionType.SELF_EXCLUSION) {
      throw ApiError.notFound('Self-exclusion');
    }

    const now = this.clock.now();
    const earliest = new Date(
      exclusion.startsAt.getTime() + MIN_EXCLUSION_MONTHS_BEFORE_LIFT * 30 * 86_400_000,
    );
    if (now < earliest) {
      throw new ApiError(
        ErrorCode.FORBIDDEN,
        `A self-exclusion cannot be lifted before ${earliest.toISOString()}`,
        { startedAt: exclusion.startsAt.toISOString(), earliestLiftAt: earliest.toISOString() },
      );
    }

    await this.prisma.selfExclusion.update({
      where: { id: exclusion.id },
      data: { endsAt: now },
    });

    await this.audit.record({
      actorId,
      action: AuditAction.EXCLUSION_LIFTED,
      entityType: AuditEntity.USER,
      entityId: userId,
      before: { exclusionId: exclusion.id, endsAt: null },
      after: { endsAt: now.toISOString(), reason },
    });
  }

  // --- internals ------------------------------------------------------------

  /**
   * A second break or exclusion may only ever end later than the one in force. This is
   * what stops "take a 90-day break, then a 1-day break" from being a way out of it.
   */
  private async assertNotShortening(userId: string, endsAt: Date | null): Promise<void> {
    const current = await this.active(userId);
    if (!current) return;

    const shortens =
      current.endsAt === null || (endsAt !== null && endsAt <= current.endsAt);

    if (shortens) {
      throw new ApiError(
        ErrorCode.FORBIDDEN,
        current.endsAt === null
          ? 'This account is excluded indefinitely; only support can lift that'
          : 'A break can only be made longer, never shorter',
        {
          type: current.type,
          endsAt: current.endsAt?.toISOString() ?? null,
        },
      );
    }
  }

  private async create(
    userId: string,
    type: ExclusionType,
    startsAt: Date,
    endsAt: Date | null,
  ): Promise<SelfExclusion> {
    const created = await this.prisma.selfExclusion.create({
      data: { userId, type, startsAt, endsAt },
    });

    await this.audit.record({
      actorId: userId,
      action:
        type === ExclusionType.BREAK ? AuditAction.BREAK_STARTED : AuditAction.SELF_EXCLUDED,
      entityType: AuditEntity.USER,
      entityId: userId,
      after: { type, startsAt: startsAt.toISOString(), endsAt: endsAt?.toISOString() ?? null },
    });

    return created;
  }
}

export function toExclusionView(exclusion: SelfExclusion): ExclusionView {
  return {
    type: exclusion.type,
    startsAt: exclusion.startsAt.toISOString(),
    endsAt: exclusion.endsAt?.toISOString() ?? null,
  };
}
