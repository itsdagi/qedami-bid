import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BidStatus, FraudSignal, PaymentPurpose, PaymentStatus, maskPhone } from '@qedami/shared';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';
import { longestLowRun } from './coverage';
import { FraudService } from './fraud.service';
import {
  IP_BURST_ACCOUNTS,
  IP_BURST_HOURS,
  SHARED_DEVICE_ACCOUNTS,
  SHARED_DEVICE_DAYS,
  SHARED_PAYER_ACCOUNTS,
  VELOCITY_BIDS,
  VELOCITY_MINUTES,
} from './fraud.constants';

/** A set of accounts that one of the linking signals ties together. */
export interface LinkedGroup {
  signal: FraudSignal;
  /** What ties them: a masked payer number, a device hash prefix, an address. */
  label: string;
  userIds: string[];
}

export interface ScanSummary {
  sharedPayer: number;
  sharedDevice: number;
  ipBurst: number;
  velocity: number;
  coordinatedCoverage: number;
  paymentMismatch: number;
}

/**
 * The six signals of the specification's table.
 *
 * Each detector is a query that finds the pattern and then asks `FraudService` to file
 * it; the service decides severity and refuses to file the same finding twice while an
 * earlier one is still open, so running a detector more often than necessary is safe
 * and the nightly scan can be as blunt as it likes.
 *
 * Two of them also run outside the scan: velocity on the bid endpoint, where it is a
 * single count, and the shared payer and coverage checks when a payment confirms bids,
 * which is the moment the evidence changes.
 *
 * Raw SQL rather than Prisma for the grouping: all three linking signals are
 * `count(DISTINCT "userId")` over a group, which the query builder cannot express.
 * Dates are always passed as parameters — the session timezone is Addis Ababa and the
 * columns have no zone, so a literal `now()` inside SQL would be three hours out.
 */
@Injectable()
export class FraudSignalsService {
  private readonly logger = new Logger(FraudSignalsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fraud: FraudService,
    private readonly clock: Clock,
  ) {}

  /** The nightly pass: every signal, over every account. */
  async scanAll(): Promise<ScanSummary> {
    const summary: ScanSummary = {
      sharedPayer: await this.sharedPayer(),
      sharedDevice: await this.sharedDevice(),
      ipBurst: await this.ipBurst(),
      velocity: await this.velocity(),
      coordinatedCoverage: await this.coordinatedCoverage(),
      paymentMismatch: await this.paymentMismatch(),
    };

    const raised = Object.values(summary).reduce((total, count) => total + count, 0);
    if (raised > 0) this.logger.warn({ summary }, `Nightly fraud scan raised ${raised} flags`);
    return summary;
  }

  // --- the linking signals --------------------------------------------------

  /** HIGH: one wallet number paid the entry fees of three or more accounts. */
  async sharedPayer(): Promise<number> {
    const groups = await this.sharedPayerGroups();
    let raised = 0;

    for (const group of groups) {
      raised += await this.fraud.raiseForGroup(group.userIds, FraudSignal.SHARED_PAYER, {
        payerPhone: group.label,
        accounts: group.userIds.length,
      });
    }
    return raised;
  }

  /** MEDIUM: one device signed in to three or more accounts inside 30 days. */
  async sharedDevice(): Promise<number> {
    const groups = await this.sharedDeviceGroups();
    let raised = 0;

    for (const group of groups) {
      raised += await this.fraud.raiseForGroup(group.userIds, FraudSignal.SHARED_DEVICE, {
        device: group.label,
        accounts: group.userIds.length,
        windowDays: SHARED_DEVICE_DAYS,
      });
    }
    return raised;
  }

  /** LOW: five or more accounts registered from one address inside a day. */
  async ipBurst(): Promise<number> {
    const groups = await this.ipBurstGroups();
    let raised = 0;

    for (const group of groups) {
      raised += await this.fraud.raiseForGroup(group.userIds, FraudSignal.SHARED_IP_BURST, {
        ip: group.label,
        accounts: group.userIds.length,
        windowHours: IP_BURST_HOURS,
      });
    }
    return raised;
  }

  // --- the rest -------------------------------------------------------------

  /** MEDIUM: more than fifty bids in one auction inside ten minutes. */
  async velocity(): Promise<number> {
    const since = new Date(this.clock.nowMs() - 24 * 3600 * 1000);

    const bursts = await this.prisma.$queryRaw<{ userId: string; auctionId: string }[]>`
      SELECT DISTINCT "userId"::text AS "userId", "auctionId"::text AS "auctionId"
      FROM (
        SELECT
          "userId",
          "auctionId",
          count(*) OVER (
            PARTITION BY "userId", "auctionId"
            ORDER BY "createdAt"
            RANGE BETWEEN CURRENT ROW AND ${Prisma.raw(`INTERVAL '${VELOCITY_MINUTES} minutes'`)} FOLLOWING
          ) AS "inWindow"
        FROM "Bid"
        WHERE "createdAt" >= ${since}
      ) windowed
      WHERE "inWindow" > ${VELOCITY_BIDS}
    `;

    let raised = 0;
    for (const burst of bursts) {
      const flag = await this.fraud.raise({
        userId: burst.userId,
        signal: FraudSignal.VELOCITY,
        details: {
          auctionId: burst.auctionId,
          bids: VELOCITY_BIDS,
          windowMinutes: VELOCITY_MINUTES,
        },
      });
      if (flag) raised += 1;
    }
    return raised;
  }

  /**
   * HIGH: accounts the linking signals tie together hold, between them, a run of
   * consecutive low amounts in one auction. One person covering a run is velocity's
   * business or nobody's; this is about a group doing together what none of them
   * could do alone, so the run must carry bids from at least two of them.
   */
  async coordinatedCoverage(): Promise<number> {
    const components = componentsOf([
      ...(await this.sharedPayerGroups()),
      ...(await this.sharedDeviceGroups()),
      ...(await this.ipBurstGroups()),
    ]);

    let raised = 0;
    for (const members of components) {
      raised += await this.coverageForGroup(members);
    }
    return raised;
  }

  /** HIGH: a payment whose provider figure never matched ours (B5). */
  async paymentMismatch(): Promise<number> {
    const failed = await this.prisma.payment.findMany({
      where: { status: PaymentStatus.FAILED, failureReason: 'AMOUNT_MISMATCH' },
      select: { id: true, userId: true, amountSantim: true },
    });

    let raised = 0;
    for (const payment of failed) {
      const flag = await this.fraud.raise({
        userId: payment.userId,
        signal: FraudSignal.PAYMENT_MISMATCH,
        details: { paymentId: payment.id, expectedSantim: payment.amountSantim },
      });
      if (flag) raised += 1;
    }
    return raised;
  }

  // --- the hooks outside the nightly scan -----------------------------------

  /**
   * Called by the bid endpoint. Only velocity: the bids it has just created are
   * `PENDING_PAYMENT` and count for nothing, so no other signal can have changed.
   */
  async onBidsPlaced(userId: string, auctionId: string): Promise<void> {
    const since = new Date(this.clock.nowMs() - VELOCITY_MINUTES * 60 * 1000);
    const bids = await this.prisma.bid.count({
      where: { userId, auctionId, createdAt: { gte: since } },
    });
    if (bids <= VELOCITY_BIDS) return;

    await this.fraud.raise({
      userId,
      signal: FraudSignal.VELOCITY,
      details: { auctionId, bids, windowMinutes: VELOCITY_MINUTES },
    });
  }

  /**
   * Called when a payment confirms bids. That is the moment a wallet number becomes
   * attached to an account and the moment an auction's confirmed amounts change, so
   * it is the moment the shared-payer and coverage checks can find something new.
   */
  async onBidsConfirmed(userId: string, auctionId: string | null): Promise<void> {
    // Narrowed to this account: the nightly scan groups the whole table, which is far
    // too much work to do again on every payment a provider confirms.
    const groups = await this.groupsFor(userId);

    for (const group of groups.filter((group) => group.signal === FraudSignal.SHARED_PAYER)) {
      await this.fraud.raiseForGroup(group.userIds, FraudSignal.SHARED_PAYER, {
        payerPhone: group.label,
        accounts: group.userIds.length,
      });
    }

    if (!auctionId) return;
    for (const members of componentsOf(groups)) {
      if (members.includes(userId)) await this.coverageForGroup(members, auctionId);
    }
  }

  /** Every linked group one account belongs to. */
  private async groupsFor(userId: string): Promise<LinkedGroup[]> {
    return [
      ...(await this.sharedPayerGroups(userId)),
      ...(await this.sharedDeviceGroups(userId)),
      ...(await this.ipBurstGroups(userId)),
    ];
  }

  // --- group queries --------------------------------------------------------

  /**
   * `userId` narrows a query to the groups that one account belongs to, which is what
   * the per-payment hook needs: the nightly scan groups the whole table, and doing
   * that again for every confirmed payment would be a table scan per webhook.
   */
  private async sharedPayerGroups(userId?: string): Promise<LinkedGroup[]> {
    const paid = Prisma.sql`"purpose" = ${PaymentPurpose.ENTRY_FEE}::"PaymentPurpose"
      AND "status" = ${PaymentStatus.PAID}::"PaymentStatus"
      AND "payerPhone" IS NOT NULL`;

    const narrow = userId
      ? Prisma.sql`AND "payerPhone" IN (
          SELECT "payerPhone" FROM "Payment" WHERE "userId" = ${userId}::uuid AND ${paid}
        )`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<{ payerPhone: string; userIds: string[] }[]>`
      SELECT "payerPhone", array_agg(DISTINCT "userId"::text) AS "userIds"
      FROM "Payment"
      WHERE ${paid}
      ${narrow}
      GROUP BY "payerPhone"
      HAVING count(DISTINCT "userId") >= ${SHARED_PAYER_ACCOUNTS}
    `;

    return rows.map((row) => ({
      signal: FraudSignal.SHARED_PAYER,
      label: maskPhone(row.payerPhone),
      userIds: row.userIds,
    }));
  }

  private async sharedDeviceGroups(userId?: string): Promise<LinkedGroup[]> {
    const since = new Date(this.clock.nowMs() - SHARED_DEVICE_DAYS * 24 * 3600 * 1000);

    const narrow = userId
      ? Prisma.sql`AND "deviceHash" IN (
          SELECT "deviceHash" FROM "Session"
          WHERE "userId" = ${userId}::uuid AND "deviceHash" IS NOT NULL
        )`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<{ deviceHash: string; userIds: string[] }[]>`
      SELECT "deviceHash", array_agg(DISTINCT "userId"::text) AS "userIds"
      FROM "Session"
      WHERE "deviceHash" IS NOT NULL AND "createdAt" >= ${since}
      ${narrow}
      GROUP BY "deviceHash"
      HAVING count(DISTINCT "userId") >= ${SHARED_DEVICE_ACCOUNTS}
    `;

    return rows.map((row) => ({
      signal: FraudSignal.SHARED_DEVICE,
      // Eight characters of the hash: enough to tell two devices apart in a review,
      // and not enough to confirm a guess at the identifier itself.
      label: row.deviceHash.slice(0, 8),
      userIds: row.userIds,
    }));
  }

  /**
   * Where an account registered from is not a column; the earliest session of the
   * account is. Registration starts a session, so the first one is the sign-up.
   */
  private async ipBurstGroups(userId?: string): Promise<LinkedGroup[]> {
    const since = new Date(this.clock.nowMs() - IP_BURST_HOURS * 3600 * 1000);

    const narrow = userId
      ? Prisma.sql`AND f."ip" IN (SELECT "ip" FROM "firstSession" WHERE "userId" = ${userId}::uuid)`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<{ ip: string; userIds: string[] }[]>`
      WITH "firstSession" AS (
        SELECT DISTINCT ON ("userId") "userId", "ip"
        FROM "Session"
        ORDER BY "userId", "createdAt" ASC
      )
      SELECT f."ip", array_agg(DISTINCT f."userId"::text) AS "userIds"
      FROM "firstSession" f
      JOIN "User" u ON u."id" = f."userId"
      WHERE f."ip" IS NOT NULL
        AND u."createdAt" >= ${since}
        AND u."role" = 'USER'::"Role"
      ${narrow}
      GROUP BY f."ip"
      HAVING count(DISTINCT f."userId") >= ${IP_BURST_ACCOUNTS}
    `;

    return rows.map((row) => ({
      signal: FraudSignal.SHARED_IP_BURST,
      label: row.ip,
      userIds: row.userIds,
    }));
  }

  // --- coverage -------------------------------------------------------------

  /** One linked group, one auction or all of them. */
  private async coverageForGroup(members: string[], onlyAuctionId?: string): Promise<number> {
    if (members.length < 2) return 0;

    const bids = await this.prisma.bid.findMany({
      where: {
        userId: { in: members },
        status: BidStatus.CONFIRMED,
        ...(onlyAuctionId ? { auctionId: onlyAuctionId } : {}),
      },
      select: { userId: true, auctionId: true, amountSantim: true },
    });
    if (bids.length === 0) return 0;

    const byAuction = new Map<string, { userId: string; amountSantim: number }[]>();
    for (const bid of bids) {
      const list = byAuction.get(bid.auctionId) ?? [];
      list.push({ userId: bid.userId, amountSantim: bid.amountSantim });
      byAuction.set(bid.auctionId, list);
    }

    let raised = 0;
    for (const [auctionId, auctionBids] of byAuction) {
      const bidders = new Set(auctionBids.map((bid) => bid.userId));
      if (bidders.size < 2) continue;

      const auction = await this.prisma.auction.findUnique({
        where: { id: auctionId },
        select: { minBidSantim: true, bidStepSantim: true },
      });
      if (!auction) continue;

      const run = longestLowRun(
        auctionBids.map((bid) => bid.amountSantim),
        auction,
      );
      if (!run) continue;

      // The run itself must be a joint effort, not one member's own ladder.
      const inRun = new Set(
        auctionBids
          .filter((bid) => bid.amountSantim >= run.fromSantim && bid.amountSantim <= run.toSantim)
          .map((bid) => bid.userId),
      );
      if (inRun.size < 2) continue;

      raised += await this.fraud.raiseForGroup(
        [...inRun],
        FraudSignal.COORDINATED_COVERAGE,
        {
          auctionId,
          fromSantim: run.fromSantim,
          toSantim: run.toSantim,
          consecutiveAmounts: run.length,
          accounts: inRun.size,
        },
      );
    }
    return raised;
  }
}

/**
 * Merge overlapping groups into connected components: an account tied to a second by
 * a shared device and to a third by a shared payer puts all three in one group, which
 * is what "accounts linked by the signals above" means.
 */
export function componentsOf(groups: LinkedGroup[]): string[][] {
  const parent = new Map<string, string>();

  const find = (id: string): string => {
    let root = parent.get(id) ?? id;
    while (root !== (parent.get(root) ?? root)) root = parent.get(root) ?? root;
    parent.set(id, root);
    return root;
  };

  const union = (a: string, b: string): void => {
    const [rootA, rootB] = [find(a), find(b)];
    if (rootA !== rootB) parent.set(rootA, rootB);
  };

  for (const group of groups) {
    for (const userId of group.userIds) if (!parent.has(userId)) parent.set(userId, userId);
    for (let index = 1; index < group.userIds.length; index += 1) {
      union(group.userIds[0], group.userIds[index]);
    }
  }

  const components = new Map<string, string[]>();
  for (const userId of parent.keys()) {
    const root = find(userId);
    components.set(root, [...(components.get(root) ?? []), userId]);
  }

  return [...components.values()].filter((members) => members.length >= 2);
}
