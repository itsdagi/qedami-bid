import { Injectable, Logger } from '@nestjs/common';
import type { SpendingLimit } from '@prisma/client';
import { ErrorCode, LimitPeriod, PaymentPurpose, PaymentStatus } from '@qedami/shared';
import { Clock } from '../../common/clock';
import { ApiError } from '../../common/errors/api-error';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { LIMIT_PERIODS, periodStart } from './periods';
import type { SetLimitsDto } from './dto';

/** How long a loosening waits before it takes effect. */
export const LIMIT_INCREASE_DELAY_HOURS = 24;

/**
 * `pendingSantim = 0` means "remove the limit when this falls due".
 *
 * The schema holds a pending change in one nullable integer, and `null` there already
 * means "nothing pending", so a pending *removal* needs a value of its own. Zero can
 * never be a real limit — a cap of nothing would stop all bidding — so it is free to
 * carry that meaning. `PUT /me/limits` refuses 0 as a limit for exactly this reason.
 */
export const PENDING_REMOVAL = 0;

/** What the entry fees a user has paid count against. */
const COUNTED_TOWARDS_LIMITS = [
  PaymentStatus.CREATED,
  PaymentStatus.PENDING,
  PaymentStatus.PAID,
];

export interface PeriodView {
  period: LimitPeriod;
  /** Null when there is no limit for this period. */
  amountSantim: number | null;
  spentSantim: number;
  /** Null when there is no limit, so nothing is left to run out of. */
  remainingSantim: number | null;
  periodStart: string;
  /** A loosening that has not taken effect yet. */
  pendingSantim: number | null;
  pendingEffectiveAt: string | null;
  /** True when the pending change removes the limit entirely. */
  pendingRemoval: boolean;
}

export interface LimitsView {
  limits: PeriodView[];
  serverTime: string;
}

export interface LimitBreach {
  period: LimitPeriod;
  limitSantim: number;
  spentSantim: number;
  remainingSantim: number;
}

/**
 * Spending limits on entry fees. A user may cap what they spend per day, week and month.
 *
 * The rule that makes this worth having: tightening takes effect at once, loosening
 * waits a day. Somebody who has just lost more than they meant to must not be able to
 * raise their own ceiling in the same minute.
 */
@Injectable()
export class LimitsService {
  private readonly logger = new Logger(LimitsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  // --- reads ----------------------------------------------------------------

  async view(userId: string): Promise<LimitsView> {
    const rows = await this.prisma.spendingLimit.findMany({ where: { userId } });
    const byPeriod = new Map(rows.map((row) => [row.period, row]));

    const limits = await Promise.all(
      LIMIT_PERIODS.map(async (period) => this.periodView(userId, period, byPeriod.get(period))),
    );

    return { limits, serverTime: this.clock.isoNow() };
  }

  /**
   * What B6 asks before taking a bid: would these entry fees take the user past a cap
   * they set themselves? Returns the most binding breach, or null when all is well.
   */
  async check(userId: string, extraSantim: number): Promise<LimitBreach | null> {
    const rows = await this.prisma.spendingLimit.findMany({ where: { userId } });
    if (rows.length === 0) return null;

    const breaches: LimitBreach[] = [];

    for (const row of rows) {
      const spentSantim = await this.spent(userId, row.period);
      const remainingSantim = Math.max(0, row.amountSantim - spentSantim);
      if (spentSantim + extraSantim > row.amountSantim) {
        breaches.push({
          period: row.period,
          limitSantim: row.amountSantim,
          spentSantim,
          remainingSantim,
        });
      }
    }

    if (breaches.length === 0) return null;

    // The one with least room is the one worth telling them about.
    return breaches.sort((a, b) => a.remainingSantim - b.remainingSantim)[0];
  }

  /** Throw the error B6 reports, or return quietly. */
  async assertWithinLimits(userId: string, extraSantim: number): Promise<void> {
    const breach = await this.check(userId, extraSantim);
    if (!breach) return;

    throw new ApiError(
      ErrorCode.SPENDING_LIMIT_EXCEEDED,
      `That would take you past the ${breach.period.toLowerCase()} limit you set`,
      {
        period: breach.period,
        remainingSantim: breach.remainingSantim,
        limitSantim: breach.limitSantim,
        spentSantim: breach.spentSantim,
      },
    );
  }

  /**
   * Entry fees charged in the current period: everything paid, and everything still
   * waiting to be paid, because an open checkout is money the user has committed.
   * A refunded payment is not spending and is not counted.
   */
  async spent(userId: string, period: LimitPeriod): Promise<number> {
    const since = periodStart(period, this.clock.now());

    const total = await this.prisma.payment.aggregate({
      where: {
        userId,
        purpose: PaymentPurpose.ENTRY_FEE,
        status: { in: COUNTED_TOWARDS_LIMITS },
        createdAt: { gte: since },
      },
      _sum: { amountSantim: true },
    });

    return total._sum.amountSantim ?? 0;
  }

  // --- writes ---------------------------------------------------------------

  /**
   * Set or clear the caps. Anything that tightens applies now; anything that loosens
   * waits `LIMIT_INCREASE_DELAY_HOURS`, and a tightening cancels a loosening that has
   * not landed yet.
   */
  async set(userId: string, dto: SetLimitsDto): Promise<LimitsView> {
    const now = this.clock.now();
    const effectiveAt = this.clock.plusHours(LIMIT_INCREASE_DELAY_HOURS, now);
    const asked = requestedChanges(dto);

    if (asked.length === 0) {
      throw ApiError.validation('Name at least one of daily, weekly or monthly');
    }

    for (const { period, amountSantim } of asked) {
      const current = await this.prisma.spendingLimit.findUnique({
        where: { userId_period: { userId, period } },
      });

      const tightens =
        amountSantim !== null && (current === null || amountSantim < current.amountSantim);

      if (tightens) {
        await this.prisma.spendingLimit.upsert({
          where: { userId_period: { userId, period } },
          create: { userId, period, amountSantim: amountSantim as number },
          // A tighter cap also cancels a loosening that was waiting.
          update: {
            amountSantim: amountSantim as number,
            pendingSantim: null,
            pendingEffectiveAt: null,
          },
        });
        await this.record(userId, period, current, { amountSantim, immediate: true });
        continue;
      }

      if (!current) {
        // Removing or raising a limit that does not exist is nothing at all.
        continue;
      }

      if (amountSantim !== null && amountSantim === current.amountSantim) {
        continue;
      }

      await this.prisma.spendingLimit.update({
        where: { userId_period: { userId, period } },
        data: {
          pendingSantim: amountSantim ?? PENDING_REMOVAL,
          pendingEffectiveAt: effectiveAt,
        },
      });
      await this.record(userId, period, current, {
        amountSantim,
        immediate: false,
        effectiveAt,
      });
    }

    return this.view(userId);
  }

  /**
   * The `limits.apply-pending` task. Loosenings land here, a few minutes late at worst,
   * which is the point: the delay is the protection.
   */
  async applyPending(): Promise<number> {
    const now = this.clock.now();

    const due = await this.prisma.spendingLimit.findMany({
      where: { pendingEffectiveAt: { lte: now }, pendingSantim: { not: null } },
    });

    for (const row of due) {
      if (row.pendingSantim === PENDING_REMOVAL) {
        await this.prisma.spendingLimit.delete({ where: { id: row.id } });
      } else {
        await this.prisma.spendingLimit.update({
          where: { id: row.id },
          data: {
            amountSantim: row.pendingSantim as number,
            pendingSantim: null,
            pendingEffectiveAt: null,
          },
        });
      }

      await this.audit.record({
        actorId: null,
        action: AuditAction.LIMIT_CHANGED,
        entityType: AuditEntity.USER,
        entityId: row.userId,
        before: { period: row.period, amountSantim: row.amountSantim },
        after: {
          period: row.period,
          amountSantim: row.pendingSantim === PENDING_REMOVAL ? null : row.pendingSantim,
          appliedAt: now.toISOString(),
        },
      });
    }

    if (due.length > 0) this.logger.log(`Applied ${due.length} pending limit changes`);
    return due.length;
  }

  // --- internals ------------------------------------------------------------

  private async periodView(
    userId: string,
    period: LimitPeriod,
    row: SpendingLimit | undefined,
  ): Promise<PeriodView> {
    const spentSantim = await this.spent(userId, period);

    return {
      period,
      amountSantim: row?.amountSantim ?? null,
      spentSantim,
      remainingSantim: row ? Math.max(0, row.amountSantim - spentSantim) : null,
      periodStart: periodStart(period, this.clock.now()).toISOString(),
      pendingSantim:
        row?.pendingSantim === PENDING_REMOVAL ? null : (row?.pendingSantim ?? null),
      pendingEffectiveAt: row?.pendingEffectiveAt?.toISOString() ?? null,
      pendingRemoval: row?.pendingSantim === PENDING_REMOVAL,
    };
  }

  private async record(
    userId: string,
    period: LimitPeriod,
    before: SpendingLimit | null,
    change: { amountSantim: number | null; immediate: boolean; effectiveAt?: Date },
  ): Promise<void> {
    await this.audit.record({
      actorId: userId,
      action: AuditAction.LIMIT_CHANGED,
      entityType: AuditEntity.USER,
      entityId: userId,
      before: { period, amountSantim: before?.amountSantim ?? null },
      after: {
        period,
        amountSantim: change.amountSantim,
        immediate: change.immediate,
        effectiveAt: change.effectiveAt?.toISOString() ?? null,
      },
    });
  }
}

/**
 * The periods this request actually names, with `null` meaning "remove the cap".
 *
 * `undefined` is absent and `null` is a removal, which is why this reads the values
 * rather than the keys: the validation pipe builds a class instance, so every declared
 * field is present as a property whether the request sent it or not.
 */
function requestedChanges(dto: SetLimitsDto): { period: LimitPeriod; amountSantim: number | null }[] {
  const wanted: [LimitPeriod, number | null | undefined][] = [
    [LimitPeriod.DAILY, dto.daily],
    [LimitPeriod.WEEKLY, dto.weekly],
    [LimitPeriod.MONTHLY, dto.monthly],
  ];

  return wanted
    .filter(([, amountSantim]) => amountSantim !== undefined)
    .map(([period, amountSantim]) => ({ period, amountSantim: amountSantim as number | null }));
}
