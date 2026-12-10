import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { JobsService, JobType, uniqueKeyFor } from '../jobs';

/** How many auctions one sweep will move, so a cron minute stays bounded. */
export const SWEEP_BATCH_SIZE = 100;

export interface SweepSummary {
  opened: string[];
  closed: string[];
  /** Auctions past `resultsAt` whose result job had gone missing and was re-queued. */
  resultJobsRestored: string[];
}

/**
 * The timed half of an auction's life. Every transition is a conditional update —
 * `WHERE id = ? AND status = ?` — inside a transaction that also writes the audit
 * entry. Two workers racing on the same auction therefore produce exactly one
 * transition and exactly one audit entry: the second transaction waits for the row
 * lock, re-reads the status, matches nothing and does nothing.
 */
@Injectable()
export class AuctionLifecycleService {
  private readonly logger = new Logger(AuctionLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly clock: Clock,
  ) {}

  /** `SCHEDULED` → `OPEN` at `startsAt`. False means somebody else already did it. */
  async open(auctionId: string): Promise<boolean> {
    return this.transition(auctionId, {
      from: 'SCHEDULED',
      to: 'OPEN',
      dueField: 'startsAt',
      action: AuditAction.AUCTION_OPENED,
    });
  }

  /** `OPEN` → `CLOSED` at `closesAt`. No new bids or payments after this. */
  async close(auctionId: string): Promise<boolean> {
    return this.transition(auctionId, {
      from: 'OPEN',
      to: 'CLOSED',
      dueField: 'closesAt',
      action: AuditAction.AUCTION_CLOSED,
    });
  }

  /**
   * Belt and braces for a job that was lost — deleted by hand, or killed with its
   * runner before it could retry. Runs every cron pass and applies any transition
   * whose time has passed, so a missing job delays an auction by a minute instead of
   * leaving it stuck.
   */
  async sweep(): Promise<SweepSummary> {
    const now = this.clock.now();
    const summary: SweepSummary = { opened: [], closed: [], resultJobsRestored: [] };

    const due = await this.prisma.auction.findMany({
      where: {
        OR: [
          { status: 'SCHEDULED', startsAt: { lte: now } },
          { status: 'OPEN', closesAt: { lte: now } },
        ],
      },
      orderBy: { startsAt: 'asc' },
      take: SWEEP_BATCH_SIZE,
      select: { id: true, status: true },
    });

    for (const auction of due) {
      if (auction.status === 'SCHEDULED') {
        if (await this.open(auction.id)) summary.opened.push(auction.id);
        // An auction whose whole window has passed closes on the next sweep, a
        // minute later, rather than skipping the OPEN state entirely.
      } else if (await this.close(auction.id)) {
        summary.closed.push(auction.id);
      }
    }

    summary.resultJobsRestored = await this.restoreResultJobs(now);

    if (summary.opened.length || summary.closed.length || summary.resultJobsRestored.length) {
      this.logger.log(
        `Sweep opened ${summary.opened.length}, closed ${summary.closed.length}, ` +
          `restored ${summary.resultJobsRestored.length} result jobs`,
      );
    }

    return summary;
  }

  // --- internals ------------------------------------------------------------

  private async transition(
    auctionId: string,
    step: {
      from: 'SCHEDULED' | 'OPEN';
      to: 'OPEN' | 'CLOSED';
      dueField: 'startsAt' | 'closesAt';
      action: AuditAction;
    },
  ): Promise<boolean> {
    const now = this.clock.now();

    return this.prisma.$transaction(async (tx) => {
      const result = await tx.auction.updateMany({
        where: { id: auctionId, status: step.from, [step.dueField]: { lte: now } },
        data: { status: step.to },
      });

      if (result.count === 0) return false;

      await this.audit.record(
        {
          actorId: null,
          action: step.action,
          entityType: AuditEntity.AUCTION,
          entityId: auctionId,
          before: { status: step.from },
          after: { status: step.to, at: now.toISOString() },
        },
        tx,
      );

      return true;
    });
  }

  /**
   * A `CLOSED` auction past `resultsAt` must have a result job waiting. B7 registers
   * the handler; until then the row simply sits in the queue, which is why the runner
   * claims only types it can actually run.
   */
  private async restoreResultJobs(now: Date): Promise<string[]> {
    const awaitingResults = await this.prisma.auction.findMany({
      where: { status: 'CLOSED', resultsAt: { lte: now } },
      take: SWEEP_BATCH_SIZE,
      select: { id: true, resultsAt: true },
    });

    const restored: string[] = [];

    for (const auction of awaitingResults) {
      const uniqueKey = uniqueKeyFor(JobType.AUCTION_RESULT, auction.id);
      // Only when the row has vanished: re-queueing a failed job every minute would
      // hide a real problem behind an endless retry.
      if (await this.jobs.findByUniqueKey(uniqueKey)) continue;

      await this.jobs.enqueue(
        JobType.AUCTION_RESULT,
        { auctionId: auction.id },
        { runAt: auction.resultsAt, uniqueKey },
      );
      restored.push(auction.id);
    }

    return restored;
  }
}
