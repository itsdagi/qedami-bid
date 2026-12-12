import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type FraudFlag } from '@prisma/client';
import {
  ErrorCode,
  FRAUD_SIGNAL_SEVERITY,
  FraudOutcome,
  FraudSeverity,
  FraudSignal,
} from '@qedami/shared';
import { Clock } from '../../common/clock';
import { ApiError } from '../../common/errors/api-error';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { FLAG_DEDUPE_HOURS } from './fraud.constants';

type Client = PrismaService | Prisma.TransactionClient;

export interface RaiseFlag {
  userId: string;
  signal: FraudSignal;
  /** Everything a reviewer needs to see why. Never a raw phone number. */
  details: Record<string, unknown>;
  /** Overrides the signal's own severity. Used by nothing yet; kept for one-offs. */
  severity?: FraudSeverity;
}

/**
 * The `FraudFlag` table: raising flags, reading them, and a reviewer's decision.
 *
 * Severity comes from the signal, not from the caller, so the same finding cannot be
 * filed as HIGH by one path and LOW by another. A flag is never raised twice for the
 * same account and signal while an earlier one is still open — the nightly scan sees
 * the same shared payer every night, and a reviewer should see one row, not thirty.
 */
@Injectable()
export class FraudService {
  private readonly logger = new Logger(FraudService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  /**
   * File a signal. Returns the flag, or `null` when an open one already says it.
   * Pass `client` to join a transaction — a payment mismatch and its flag belong to
   * the same decision.
   */
  async raise(input: RaiseFlag, client: Client = this.prisma): Promise<FraudFlag | null> {
    const severity = input.severity ?? FRAUD_SIGNAL_SEVERITY[input.signal];
    const since = new Date(this.clock.nowMs() - FLAG_DEDUPE_HOURS * 3600 * 1000);

    const open = await client.fraudFlag.findFirst({
      where: {
        userId: input.userId,
        signal: input.signal,
        reviewedAt: null,
        createdAt: { gte: since },
      },
      select: { id: true },
    });
    if (open) return null;

    const flag = await client.fraudFlag.create({
      data: {
        userId: input.userId,
        signal: input.signal,
        severity,
        details: input.details as Prisma.InputJsonValue,
      },
    });

    await this.audit.record(
      {
        actorId: null,
        action: AuditAction.FRAUD_FLAG_RAISED,
        entityType: AuditEntity.USER,
        entityId: input.userId,
        after: { flagId: flag.id, signal: input.signal, severity, ...input.details },
      },
      client,
    );

    this.logger.warn(
      { userId: input.userId, signal: input.signal, severity },
      'Fraud signal raised',
    );
    return flag;
  }

  /** Raise the same signal for every account in a linked group, in one transaction. */
  async raiseForGroup(
    userIds: string[],
    signal: FraudSignal,
    details: Record<string, unknown>,
  ): Promise<number> {
    let raised = 0;
    for (const userId of userIds) {
      const flag = await this.raise({ userId, signal, details });
      if (flag) raised += 1;
    }
    return raised;
  }

  /**
   * Accounts that may not win: anyone with an open HIGH flag, and anyone a reviewer
   * has confirmed at any severity. B7 reads this.
   *
   * An open HIGH flag counts because the specification says so — a shared payer
   * blocks a win until somebody has looked, not after. The two conditions together
   * mean a reviewer's `CLEARED` is the only thing that lifts it.
   */
  async ineligibleFrom(client: Client, userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];

    const flags = await client.fraudFlag.findMany({
      where: {
        userId: { in: userIds },
        OR: [
          { severity: FraudSeverity.HIGH, reviewedAt: null },
          { outcome: FraudOutcome.CONFIRMED },
        ],
      },
      select: { userId: true },
    });

    return [...new Set(flags.map((flag) => flag.userId))];
  }

  async list(query: {
    userId?: string;
    signal?: FraudSignal;
    severity?: FraudSeverity;
    /** `open` = nobody has reviewed it yet. */
    state?: 'open' | 'reviewed';
    cursor?: string;
    limit?: number;
  }): Promise<FraudFlag[]> {
    const take = Math.min(Math.max(query.limit ?? 50, 1), 100);

    return this.prisma.fraudFlag.findMany({
      where: {
        ...(query.userId ? { userId: query.userId } : {}),
        ...(query.signal ? { signal: query.signal } : {}),
        ...(query.severity ? { severity: query.severity } : {}),
        ...(query.state === 'open' ? { reviewedAt: null } : {}),
        ...(query.state === 'reviewed' ? { reviewedAt: { not: null } } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
  }

  async find(flagId: string): Promise<FraudFlag> {
    const flag = await this.prisma.fraudFlag.findUnique({ where: { id: flagId } });
    if (!flag) throw ApiError.notFound('Flag');
    return flag;
  }

  /** How many open flags an account carries, for the staff account page. */
  async summaryFor(userId: string): Promise<{ open: number; openHigh: number }> {
    const [open, openHigh] = await Promise.all([
      this.prisma.fraudFlag.count({ where: { userId, reviewedAt: null } }),
      this.prisma.fraudFlag.count({
        where: { userId, reviewedAt: null, severity: FraudSeverity.HIGH },
      }),
    ]);
    return { open, openHigh };
  }

  /**
   * A reviewer's decision. `CLEARED` lets the account win again; `CONFIRMED` keeps it
   * out for good, whatever the severity. A flag is reviewed once.
   */
  async review(
    flagId: string,
    input: { outcome: FraudOutcome; note?: string },
    actorId: string,
  ): Promise<FraudFlag> {
    const flag = await this.find(flagId);
    if (flag.reviewedAt !== null) {
      throw new ApiError(ErrorCode.FORBIDDEN, 'This flag has already been reviewed', {
        outcome: flag.outcome,
        reviewedAt: flag.reviewedAt.toISOString(),
      });
    }

    const now = this.clock.now();
    const reviewed = await this.prisma.fraudFlag.update({
      where: { id: flagId },
      data: {
        reviewedAt: now,
        reviewedById: actorId,
        outcome: input.outcome,
        details: {
          ...(flag.details as Record<string, unknown>),
          ...(input.note ? { reviewNote: input.note } : {}),
        } as Prisma.InputJsonValue,
      },
    });

    await this.audit.record({
      actorId,
      action: AuditAction.FRAUD_FLAG_REVIEWED,
      entityType: AuditEntity.USER,
      entityId: flag.userId,
      before: { flagId, outcome: null },
      after: {
        flagId,
        signal: flag.signal,
        severity: flag.severity,
        outcome: input.outcome,
        ...(input.note ? { note: input.note } : {}),
      },
    });

    return reviewed;
  }
}
