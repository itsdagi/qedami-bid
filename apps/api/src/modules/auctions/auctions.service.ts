import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type Auction } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { ErrorCode, FeedbackMode, PaymentPurpose, PaymentStatus } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { Clock } from '../../common/clock';
import { buildPage, pageSize, type Page } from '../../common/pagination';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { StorageService } from '../../infra/storage.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { JobsService, JobType, uniqueKeyFor } from '../jobs';
import { checkPublishable, type FieldProblem } from './auction-publish.checks';
import { toAdminBidRow, toAdminView, type AdminAuctionView, type AdminBidRow } from './auction.view';
import type { CancelAuctionDto, CreateAuctionDto, UpdateAuctionDto } from './dto';

/** What an `OPEN` auction still allows: words, pictures, promotion, and more time. */
export const EDITABLE_WHEN_OPEN = [
  'titleAm',
  'titleEn',
  'descriptionAm',
  'descriptionEn',
  'images',
  'featured',
  'closesAt',
  'resultsAt',
] as const;

/** Statuses an auction may be cancelled from. */
export const CANCELLABLE_STATUSES = ['DRAFT', 'SCHEDULED', 'OPEN'] as const;

/** Who did it, for the audit entry. */
export interface ActorContext {
  actorId: string;
  ip?: string | null;
}

/** How long before an auction closes its bidders are warned (B11). */
export const CLOSING_SOON_HOURS_BEFORE = 1;

@Injectable()
export class AuctionsService {
  private readonly logger = new Logger(AuctionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly storage: StorageService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  // --- reads ----------------------------------------------------------------

  async adminList(
    status: string | undefined,
    cursor?: string,
    limit?: number,
  ): Promise<Page<AdminAuctionView>> {
    const take = pageSize(limit);

    const rows = await this.prisma.auction.findMany({
      where: status ? { status: status as Auction['status'] } : {},
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    const page = buildPage(rows, take);
    return { data: page.data.map((row) => this.adminView(row)), meta: page.meta };
  }

  async adminFind(id: string): Promise<AdminAuctionView> {
    return this.adminView(await this.require(id));
  }

  /**
   * The bid list, for staff, and only once the auction has stopped taking bids.
   *
   * This is the rule the whole admin API is built around: while an auction is
   * `SCHEDULED` or `OPEN`, nobody inside the company can see what has been bid, because
   * knowing the amounts is knowing the answer. A `DRAFT` is allowed through because it
   * has no bids to hide. The read is audited — who looked, and at what — since after
   * the close the amounts are the one thing worth leaking.
   */
  async adminBids(
    auctionId: string,
    actor: ActorContext,
    cursor?: string,
    limit?: number,
  ): Promise<Page<AdminBidRow>> {
    const auction = await this.require(auctionId);

    if (auction.status === 'SCHEDULED' || auction.status === 'OPEN') {
      throw new ApiError(
        ErrorCode.BIDS_HIDDEN_UNTIL_CLOSE,
        'Nobody sees the amounts while the auction is still taking bids',
        { status: auction.status, visibleAfter: auction.closesAt.toISOString() },
      );
    }

    const take = pageSize(limit);

    const rows = await this.prisma.bid.findMany({
      where: { auctionId },
      // The order the winning rule reads them in: cheapest first.
      orderBy: [{ amountSantim: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: { user: { select: { id: true, fullName: true, phone: true } } },
    });

    const page = buildPage(rows, take);

    await this.audit.record({
      actorId: actor.actorId,
      action: AuditAction.BIDS_VIEWED,
      entityType: AuditEntity.AUCTION,
      entityId: auctionId,
      after: { status: auction.status, rows: page.data.length, cursor: cursor ?? null },
      ip: actor.ip,
    });

    return { data: page.data.map(toAdminBidRow), meta: page.meta };
  }

  // --- writes ---------------------------------------------------------------

  async create(dto: CreateAuctionDto, actor: ActorContext): Promise<AdminAuctionView> {
    const times = this.readTimes(dto.startsAt, dto.closesAt, dto.resultsAt);
    const data = {
      slug: dto.slug ?? (await this.deriveSlug(dto.titleEn)),
      titleAm: dto.titleAm,
      titleEn: dto.titleEn,
      descriptionAm: dto.descriptionAm,
      descriptionEn: dto.descriptionEn,
      images: dto.images ?? [],
      retailValueSantim: dto.retailValueSantim,
      minBidSantim: dto.minBidSantim ?? 1,
      maxBidSantim: dto.maxBidSantim,
      bidStepSantim: dto.bidStepSantim ?? 1,
      entryFeeSantim: dto.entryFeeSantim,
      deliveryFeeSantim: dto.deliveryFeeSantim ?? 0,
      maxBidsPerUser: dto.maxBidsPerUser ?? null,
      feedbackMode: (dto.feedbackMode ?? FeedbackMode.OWN_STATUS) as Auction['feedbackMode'],
      featured: dto.featured ?? false,
      ...times,
      createdById: actor.actorId,
    };

    this.assertStorable(data);

    let auction: Auction;
    try {
      auction = await this.prisma.auction.create({ data });
    } catch (error) {
      throw this.translate(error, 'slug');
    }

    await this.audit.record({
      actorId: actor.actorId,
      action: AuditAction.AUCTION_CREATED,
      entityType: AuditEntity.AUCTION,
      entityId: auction.id,
      after: this.auditSnapshot(auction),
      ip: actor.ip,
    });

    return this.adminView(auction);
  }

  /**
   * Edit rules by status: a draft is free, a scheduled auction is free until it
   * starts, and an open one may only change words, pictures, `featured` and the two
   * end times — later, never earlier. Everything after that is frozen.
   */
  async update(id: string, dto: UpdateAuctionDto, actor: ActorContext): Promise<AdminAuctionView> {
    const auction = await this.require(id);
    const changes = this.changedFields(auction, dto);

    if (changes.length === 0) return this.adminView(auction);

    const frozen = changes.filter((field) => !this.mayChange(auction, field));
    if (frozen.length > 0) {
      throw new ApiError(
        ErrorCode.AUCTION_FROZEN_FIELD,
        `These fields cannot be changed while an auction is ${auction.status}: ${frozen.join(', ')}`,
        { status: auction.status, fields: frozen, editable: this.editableFields(auction) },
      );
    }

    const data = this.buildUpdate(auction, dto, changes);
    this.assertStorable({
      startsAt: (data.startsAt as Date | undefined) ?? auction.startsAt,
      closesAt: (data.closesAt as Date | undefined) ?? auction.closesAt,
      resultsAt: (data.resultsAt as Date | undefined) ?? auction.resultsAt,
      minBidSantim: (data.minBidSantim as number | undefined) ?? auction.minBidSantim,
      maxBidSantim: (data.maxBidSantim as number | undefined) ?? auction.maxBidSantim,
      bidStepSantim: (data.bidStepSantim as number | undefined) ?? auction.bidStepSantim,
    });

    const updated = await this.prisma.auction
      .update({ where: { id }, data: data as Prisma.AuctionUpdateInput })
      .catch((error: unknown) => {
        throw this.translate(error, 'slug');
      });

    // Every edit after publish is auditable; a draft's churn is not worth the rows.
    if (auction.status !== 'DRAFT') {
      await this.audit.record({
        actorId: actor.actorId,
        action: AuditAction.AUCTION_UPDATED,
        entityType: AuditEntity.AUCTION,
        entityId: id,
        before: pick(this.auditSnapshot(auction), changes),
        after: pick(this.auditSnapshot(updated), changes),
        ip: actor.ip,
      });
    }

    await this.reschedule(auction, updated);
    return this.adminView(updated);
  }

  /** `DRAFT` → `SCHEDULED`, once every publish check passes. */
  async publish(id: string, actor: ActorContext): Promise<AdminAuctionView> {
    const auction = await this.require(id);

    if (auction.status !== 'DRAFT') {
      throw new ApiError(
        ErrorCode.AUCTION_NOT_OPEN,
        `Only a draft can be published; this auction is ${auction.status}`,
        { status: auction.status },
      );
    }

    const problems = checkPublishable(auction, {
      now: this.clock.now(),
      settlementWindowMinutes: this.config.get('SETTLEMENT_WINDOW_MINUTES'),
    });
    if (problems.length > 0) throw publishRefused(problems);

    const result = await this.prisma.auction.updateMany({
      where: { id, status: 'DRAFT' },
      data: { status: 'SCHEDULED' },
    });
    if (result.count === 0) {
      throw new ApiError(ErrorCode.AUCTION_NOT_OPEN, 'That auction is no longer a draft');
    }

    const published = await this.require(id);
    await this.scheduleLifecycleJobs(published);

    await this.audit.record({
      actorId: actor.actorId,
      action: AuditAction.AUCTION_PUBLISHED,
      entityType: AuditEntity.AUCTION,
      entityId: id,
      before: { status: 'DRAFT' },
      after: {
        status: 'SCHEDULED',
        startsAt: published.startsAt.toISOString(),
        closesAt: published.closesAt.toISOString(),
        resultsAt: published.resultsAt.toISOString(),
      },
      ip: actor.ip,
    });

    return this.adminView(published);
  }

  /**
   * Cancel with a reason. An auction that was already open has taken money, so every
   * paid entry fee gets a refund job; B5 runs them.
   */
  async cancel(
    id: string,
    dto: CancelAuctionDto,
    actor: ActorContext,
  ): Promise<AdminAuctionView & { refundsQueued: number }> {
    const auction = await this.require(id);

    if (!(CANCELLABLE_STATUSES as readonly string[]).includes(auction.status)) {
      throw new ApiError(
        ErrorCode.AUCTION_NOT_OPEN,
        `An auction that is ${auction.status} can no longer be cancelled`,
        { status: auction.status, cancellableFrom: CANCELLABLE_STATUSES },
      );
    }

    const result = await this.prisma.auction.updateMany({
      where: { id, status: auction.status },
      data: { status: 'CANCELLED', cancelReason: dto.reason },
    });
    if (result.count === 0) {
      throw new ApiError(ErrorCode.AUCTION_NOT_OPEN, 'That auction changed while you were asking');
    }

    for (const type of [
      JobType.AUCTION_OPEN,
      JobType.AUCTION_CLOSING_SOON,
      JobType.AUCTION_CLOSE,
      JobType.AUCTION_RESULT,
    ]) {
      await this.jobs.cancel(uniqueKeyFor(type, id));
    }

    const refundsQueued = auction.status === 'OPEN' ? await this.queueRefunds(id) : 0;

    await this.audit.record({
      actorId: actor.actorId,
      action: AuditAction.AUCTION_CANCELLED,
      entityType: AuditEntity.AUCTION,
      entityId: id,
      before: { status: auction.status },
      after: { status: 'CANCELLED', reason: dto.reason, refundsQueued },
      ip: actor.ip,
    });

    return { ...this.adminView(await this.require(id)), refundsQueued };
  }

  // --- internals ------------------------------------------------------------

  private async require(id: string): Promise<Auction> {
    const auction = await this.prisma.auction.findUnique({ where: { id } });
    if (!auction) throw ApiError.notFound('Auction');
    return auction;
  }

  private adminView(auction: Auction): AdminAuctionView {
    return toAdminView(auction, {
      imageUrl: (key) => this.storage.publicUrl(key),
      now: this.clock.now(),
    });
  }

  /** On publish: one job per transition, keyed so a reschedule moves it. */
  private async scheduleLifecycleJobs(auction: Auction): Promise<void> {
    const plan = [
      { type: JobType.AUCTION_OPEN, runAt: auction.startsAt },
      { type: JobType.AUCTION_CLOSING_SOON, runAt: closingSoonAt(auction) },
      { type: JobType.AUCTION_CLOSE, runAt: auction.closesAt },
      { type: JobType.AUCTION_RESULT, runAt: auction.resultsAt },
    ];

    for (const step of plan) {
      await this.jobs.enqueue(
        step.type,
        { auctionId: auction.id },
        { runAt: step.runAt, uniqueKey: uniqueKeyFor(step.type, auction.id) },
      );
    }
  }

  /** Moving a time moves its job; a draft has no jobs to move. */
  private async reschedule(before: Auction, after: Auction): Promise<void> {
    if (before.status === 'DRAFT') return;

    const moves = [
      { type: JobType.AUCTION_OPEN, from: before.startsAt, to: after.startsAt },
      {
        type: JobType.AUCTION_CLOSING_SOON,
        from: closingSoonAt(before),
        to: closingSoonAt(after),
      },
      { type: JobType.AUCTION_CLOSE, from: before.closesAt, to: after.closesAt },
      { type: JobType.AUCTION_RESULT, from: before.resultsAt, to: after.resultsAt },
    ];

    for (const move of moves) {
      if (move.from.getTime() === move.to.getTime()) continue;
      await this.jobs.enqueue(
        move.type,
        { auctionId: after.id },
        { runAt: move.to, uniqueKey: uniqueKeyFor(move.type, after.id) },
      );
    }
  }

  /**
   * One refund job per paid entry fee in this auction. Keyed by payment, so running
   * cancel twice cannot pay anybody twice.
   */
  private async queueRefunds(auctionId: string): Promise<number> {
    const payments = await this.prisma.payment.findMany({
      where: {
        purpose: PaymentPurpose.ENTRY_FEE,
        status: PaymentStatus.PAID,
        bids: { some: { auctionId } },
      },
      select: { id: true, userId: true, amountSantim: true },
    });

    for (const payment of payments) {
      await this.jobs.enqueue(
        JobType.PAYMENT_REFUND,
        {
          paymentId: payment.id,
          userId: payment.userId,
          amountSantim: payment.amountSantim,
          reason: 'AUCTION_CANCELLED',
          auctionId,
        },
        { uniqueKey: uniqueKeyFor(JobType.PAYMENT_REFUND, payment.id) },
      );
    }

    if (payments.length > 0) {
      this.logger.log(`Queued ${payments.length} refunds for cancelled auction ${auctionId}`);
    }
    return payments.length;
  }

  // --- edit rules -----------------------------------------------------------

  private editableFields(auction: Auction): string[] {
    if (auction.status === 'DRAFT') return ['*'];
    if (auction.status === 'SCHEDULED' && auction.startsAt > this.clock.now()) return ['*'];
    if (auction.status === 'SCHEDULED' || auction.status === 'OPEN') {
      return [...EDITABLE_WHEN_OPEN];
    }
    return [];
  }

  private mayChange(auction: Auction, field: string): boolean {
    const editable = this.editableFields(auction);
    return editable[0] === '*' || editable.includes(field);
  }

  /** Fields the request actually asks to change, ignoring ones sent unchanged. */
  private changedFields(auction: Auction, dto: UpdateAuctionDto): string[] {
    const changed: string[] = [];

    for (const [field, value] of Object.entries(dto)) {
      if (value === undefined) continue;
      const current = (auction as unknown as Record<string, unknown>)[field];

      if (field === 'startsAt' || field === 'closesAt' || field === 'resultsAt') {
        if ((current as Date).getTime() !== Date.parse(value as string)) changed.push(field);
        continue;
      }
      if (field === 'images') {
        if (JSON.stringify(current) !== JSON.stringify(value)) changed.push(field);
        continue;
      }
      if (field === 'maxBidsPerUser') {
        if ((current ?? null) !== (value ?? null)) changed.push(field);
        continue;
      }
      if (current !== value) changed.push(field);
    }

    return changed;
  }

  private buildUpdate(
    auction: Auction,
    dto: UpdateAuctionDto,
    changes: string[],
  ): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    const frozenTimes = auction.status === 'OPEN' || auction.status === 'SCHEDULED';

    for (const field of changes) {
      const value = (dto as unknown as Record<string, unknown>)[field];

      if (field === 'startsAt' || field === 'closesAt' || field === 'resultsAt') {
        const next = new Date(value as string);
        // A live auction may be extended, never cut short: bidders have paid for the
        // window they were told about.
        if (
          auction.status === 'OPEN' &&
          next < (auction as unknown as Record<string, Date>)[field]
        ) {
          throw ApiError.validation(`${field} can only be moved later while an auction is open`, {
            fields: [
              {
                field,
                constraints: [
                  `${field} is ${(auction as unknown as Record<string, Date>)[field].toISOString()}; ` +
                    `${next.toISOString()} is earlier`,
                ],
              },
            ],
          });
        }
        if (auction.status === 'OPEN' && field === 'closesAt' && next <= this.clock.now()) {
          throw ApiError.validation('closesAt must be in the future', {
            fields: [{ field, constraints: ['closesAt must be in the future'] }],
          });
        }
        data[field] = next;
        continue;
      }

      if (field === 'maxBidsPerUser') {
        data[field] = (value as number | undefined) ?? null;
        continue;
      }

      data[field] = value;
    }

    // Keep the settlement window honest when either end time moves.
    if (frozenTimes && (data.closesAt || data.resultsAt)) {
      const closesAt = (data.closesAt as Date | undefined) ?? auction.closesAt;
      const resultsAt = (data.resultsAt as Date | undefined) ?? auction.resultsAt;
      const window = this.config.get('SETTLEMENT_WINDOW_MINUTES');
      if (resultsAt.getTime() - closesAt.getTime() < window * 60 * 1000) {
        throw publishRefused([
          {
            field: 'resultsAt',
            constraints: [`resultsAt must be at least ${window} minutes after closesAt`],
          },
        ]);
      }
    }

    return data;
  }

  // --- validation -----------------------------------------------------------

  private readTimes(startsAt: string, closesAt: string, resultsAt: string) {
    return {
      startsAt: new Date(startsAt),
      closesAt: new Date(closesAt),
      resultsAt: new Date(resultsAt),
    };
  }

  /**
   * The database has CHECK constraints on the times and the bid range. Checking them
   * here turns a Postgres error into a message naming the field.
   */
  private assertStorable(data: {
    startsAt: Date;
    closesAt: Date;
    resultsAt: Date;
    minBidSantim: number;
    maxBidSantim: number;
    bidStepSantim: number;
  }): void {
    const problems: FieldProblem[] = [];

    if (data.startsAt >= data.closesAt) {
      problems.push({ field: 'closesAt', constraints: ['closesAt must be after startsAt'] });
    }
    if (data.closesAt >= data.resultsAt) {
      problems.push({ field: 'resultsAt', constraints: ['resultsAt must be after closesAt'] });
    }
    if (data.maxBidSantim <= data.minBidSantim) {
      problems.push({
        field: 'maxBidSantim',
        constraints: ['maxBidSantim must be greater than minBidSantim'],
      });
    }

    if (problems.length > 0) {
      throw ApiError.validation('Check the highlighted fields', { fields: problems });
    }
  }

  /** `samsung-a55`, with a short suffix if that name is taken. */
  private async deriveSlug(titleEn: string): Promise<string> {
    const base =
      titleEn
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'auction';

    if (!(await this.prisma.auction.findUnique({ where: { slug: base } }))) return base;

    // Random rather than a counter: two admins creating at once cannot collide.
    return `${base}-${randomBytes(3).toString('hex')}`;
  }

  private auditSnapshot(auction: Auction): Record<string, unknown> {
    return {
      slug: auction.slug,
      titleAm: auction.titleAm,
      titleEn: auction.titleEn,
      descriptionAm: auction.descriptionAm,
      descriptionEn: auction.descriptionEn,
      images: auction.images,
      retailValueSantim: auction.retailValueSantim,
      minBidSantim: auction.minBidSantim,
      maxBidSantim: auction.maxBidSantim,
      bidStepSantim: auction.bidStepSantim,
      entryFeeSantim: auction.entryFeeSantim,
      deliveryFeeSantim: auction.deliveryFeeSantim,
      maxBidsPerUser: auction.maxBidsPerUser,
      feedbackMode: auction.feedbackMode,
      featured: auction.featured,
      startsAt: auction.startsAt.toISOString(),
      closesAt: auction.closesAt.toISOString(),
      resultsAt: auction.resultsAt.toISOString(),
      status: auction.status,
    };
  }

  /** A unique-constraint clash is the admin's problem to fix, not a 500. */
  private translate(error: unknown, field: string): unknown {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return ApiError.validation('That slug is already taken', {
        fields: [{ field, constraints: ['slug must be unique'] }],
      });
    }
    return error;
  }
}

function publishRefused(problems: FieldProblem[]): ApiError {
  return new ApiError(
    ErrorCode.VALIDATION_FAILED,
    'This auction is not ready to publish. Fix the highlighted fields.',
    { fields: problems },
  );
}

function pick(source: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((f) => f in source).map((f) => [f, source[f]]));
}

/**
 * When the hour's warning goes out: `closesAt − 1 h`. B11 sends it; the time is
 * scheduled here with the rest of the lifecycle, so moving a close moves the warning.
 */
export function closingSoonAt(auction: Pick<Auction, 'closesAt'>): Date {
  return new Date(auction.closesAt.getTime() - CLOSING_SOON_HOURS_BEFORE * 3_600_000);
}
