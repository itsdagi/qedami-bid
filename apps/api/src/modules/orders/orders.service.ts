import { Injectable, Logger } from '@nestjs/common';
import type { Auction, Order } from '@prisma/client';
import { ErrorCode, OrderStatus, PaymentStatus, Role } from '@qedami/shared';
import { Clock } from '../../common/clock';
import { DomainEvent, DomainEvents } from '../../common/domain-events';
import { ApiError } from '../../common/errors/api-error';
import { buildPage, pageSize, type Page } from '../../common/pagination';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { JobsService } from '../jobs';
import { PaymentEventSource, PaymentVerificationService, PaymentsService } from '../payments';
import { ResultsService, computeResult } from '../results';
import { toOrderView, hasDelivery, type OrderView } from './order.view';
import { cancelWinnerOrderJobs, scheduleWinnerOrderJobs, winnerOrderFields } from './winner-order';
import type { DeliveryDto, FulfilmentStatus, OrderStatusDto, PayOrderDto } from './dto';

/** Which status an order may be moved to, and from where. */
export const FULFILMENT_FLOW: Record<FulfilmentStatus, OrderStatus[]> = {
  PREPARING: [OrderStatus.PAID],
  SHIPPED: [OrderStatus.PREPARING],
  DELIVERED: [OrderStatus.SHIPPED, OrderStatus.PREPARING],
};

/** Delivery details can still be corrected while the order is in these states. */
const DELIVERY_EDITABLE: OrderStatus[] = [OrderStatus.AWAITING_PAYMENT, OrderStatus.PAID];

const ORDER_INCLUDE = {
  auction: { select: { id: true, slug: true, titleAm: true, titleEn: true, status: true } },
  payment: { select: { id: true, status: true, checkoutUrl: true } },
} as const;

export interface ExpiryOutcome {
  orderId: string;
  outcome: 'PAID' | 'FORFEITED' | 'ALREADY_SETTLED';
  /** The order the next winner was given, when there was one. */
  fallbackOrderId?: string;
  auctionStatus?: string;
}

/**
 * The winner's half of the game: pay the winning amount plus delivery within
 * `WINNER_PAYMENT_HOURS`, say where it is going, and receive it.
 *
 * A winner who does not pay loses the prize to the next lowest unique bid, which is
 * what keeps an unpaid win from ending the auction with nobody getting anything.
 */
@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly verification: PaymentVerificationService,
    private readonly results: ResultsService,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    private readonly events: DomainEvents,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  // --- reads ----------------------------------------------------------------

  async listForUser(userId: string, cursor?: string, limit?: number): Promise<Page<OrderView>> {
    const take = pageSize(limit);

    const rows = await this.prisma.order.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: ORDER_INCLUDE,
    });

    const page = buildPage(rows, take);
    return { data: page.data.map(toOrderView), meta: page.meta };
  }

  /** The owner, or any member of staff. Nobody else learns the order exists. */
  async findFor(orderId: string, userId: string, role: Role): Promise<OrderView> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw ApiError.notFound('Order');

    const isStaff = role === Role.ADMIN || role === Role.SUPPORT;
    if (order.userId !== userId && !isStaff) throw ApiError.notFound('Order');

    return toOrderView(order);
  }

  // --- the winner's side ----------------------------------------------------

  /** Where the prize is going. Correctable until it has been handed to a courier. */
  async setDelivery(orderId: string, userId: string, dto: DeliveryDto): Promise<OrderView> {
    const order = await this.requireOwned(orderId, userId);

    if (!DELIVERY_EDITABLE.includes(order.status as OrderStatus)) {
      throw new ApiError(
        ErrorCode.FORBIDDEN,
        `Delivery details can no longer be changed once an order is ${order.status}`,
        { status: order.status },
      );
    }

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: {
        recipientName: dto.recipientName,
        recipientPhone: dto.recipientPhone,
        city: dto.city,
        subCity: dto.subCity,
        addressLine: dto.addressLine,
        deliveryNote: dto.deliveryNote ?? null,
      },
      include: ORDER_INCLUDE,
    });

    return toOrderView(updated);
  }

  /**
   * The winner's checkout: the winning amount plus delivery, in one payment that
   * expires with the deadline rather than fifteen minutes after it.
   *
   * Spending limits (B10) deliberately do not apply — this is the prize they have
   * already won, not a new bet.
   */
  async pay(
    orderId: string,
    userId: string,
    dto: PayOrderDto,
  ): Promise<{ paymentId: string; checkoutUrl: string; expiresAt: string }> {
    const order = await this.requireOwned(orderId, userId);

    if (order.status !== OrderStatus.AWAITING_PAYMENT) {
      throw new ApiError(
        ErrorCode.FORBIDDEN,
        order.status === OrderStatus.FORFEITED
          ? 'The deadline for this order has passed'
          : `This order is already ${order.status}`,
        { status: order.status },
      );
    }

    // Nothing is charged before we know where the prize is going.
    if (!hasDelivery(order)) {
      throw new ApiError(
        ErrorCode.DELIVERY_DETAILS_REQUIRED,
        'Add the delivery details before paying',
        { missing: missingDeliveryFields(order) },
      );
    }

    const existing = order.paymentId
      ? await this.prisma.payment.findUnique({ where: { id: order.paymentId } })
      : null;

    // A checkout that is still open is the one to send them back to.
    if (
      existing &&
      (existing.status === PaymentStatus.PENDING || existing.status === PaymentStatus.CREATED) &&
      existing.checkoutUrl &&
      existing.expiresAt > this.clock.now()
    ) {
      return {
        paymentId: existing.id,
        checkoutUrl: existing.checkoutUrl,
        expiresAt: existing.expiresAt.toISOString(),
      };
    }

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, phone: true, fullName: true },
    });

    const checkout = await this.payments.createOrderPayment({
      user,
      order,
      auctionTitle: order.auction.titleEn,
      method: dto.method,
    });

    await this.prisma.order.update({
      where: { id: orderId },
      data: { paymentId: checkout.paymentId },
    });

    return checkout;
  }

  // --- staff ----------------------------------------------------------------

  /**
   * `PAID → PREPARING → SHIPPED → DELIVERED`. Delivering the order completes the
   * auction: the prize has reached the person who won it, and nothing is left to do.
   */
  async setStatus(orderId: string, dto: OrderStatusDto, actorId: string): Promise<OrderView> {
    const { status, trackingNote, identityChecked } = dto;

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw ApiError.notFound('Order');

    const allowed = FULFILMENT_FLOW[status];
    if (!allowed.includes(order.status as OrderStatus)) {
      throw new ApiError(
        ErrorCode.FORBIDDEN,
        `An order that is ${order.status} cannot be marked ${status}`,
        { status: order.status, allowedFrom: allowed },
      );
    }

    if (status === 'SHIPPED' && !hasDelivery(order)) {
      throw new ApiError(
        ErrorCode.DELIVERY_DETAILS_REQUIRED,
        'This order has no delivery address yet',
        { missing: missingDeliveryFields(order) },
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.order.update({
        where: { id: orderId },
        data: {
          status,
          ...(trackingNote === undefined ? {} : { trackingNote }),
        },
        include: ORDER_INCLUDE,
      });

      if (status === 'DELIVERED') {
        await tx.auction.updateMany({
          where: { id: order.auctionId, status: 'RESULTED' },
          data: { status: 'COMPLETED' },
        });
      }

      await this.audit.record(
        {
          actorId,
          action: AuditAction.ORDER_STATUS_CHANGED,
          entityType: AuditEntity.ORDER,
          entityId: orderId,
          before: { status: order.status },
          after: {
            status,
            trackingNote: trackingNote ?? order.trackingNote,
            // B9 asks that the handover check be recorded, and only that it happened.
            ...(status === 'DELIVERED' ? { identityChecked: identityChecked === true } : {}),
          },
        },
        tx,
      );

      return row;
    });

    if (status === 'SHIPPED') {
      this.events.emit(DomainEvent.ORDER_SHIPPED, {
        orderId,
        auctionId: order.auctionId,
        userId: order.userId,
      });
    }

    return toOrderView(updated);
  }

  /** `GET /admin/orders`, newest first, optionally narrowed by status. */
  async adminList(
    status: OrderStatus | undefined,
    cursor?: string,
    limit?: number,
  ): Promise<Page<OrderView>> {
    const take = pageSize(limit);

    const rows = await this.prisma.order.findMany({
      where: status ? { status } : {},
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: ORDER_INCLUDE,
    });

    const page = buildPage(rows, take);
    return { data: page.data.map(toOrderView), meta: page.meta };
  }

  /**
   * Paid outside the providers. B9 flagged the case: a wallet has a minimum
   * transaction amount, and a prize can be worth less than it, so the winner pays in
   * cash or by bank transfer and an admin records the reference.
   *
   * No `Payment` row is written — no provider took this money, and inventing one would
   * put a fiction in the ledger the reconciler reads. The audit entry is the record,
   * which is why the reference is required.
   */
  async markPaid(
    orderId: string,
    input: { reference: string; note?: string },
    actorId: string,
  ): Promise<OrderView> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw ApiError.notFound('Order');

    if (order.status !== OrderStatus.AWAITING_PAYMENT) {
      throw new ApiError(
        ErrorCode.FORBIDDEN,
        `An order that is ${order.status} cannot be marked paid`,
        { status: order.status },
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.order.update({
        where: { id: orderId },
        data: { status: OrderStatus.PAID },
        include: ORDER_INCLUDE,
      });

      await this.audit.record(
        {
          actorId,
          action: AuditAction.ORDER_MARKED_PAID,
          entityType: AuditEntity.ORDER,
          entityId: orderId,
          before: { status: order.status },
          after: {
            status: OrderStatus.PAID,
            totalSantim: order.totalSantim,
            reference: input.reference,
            note: input.note ?? null,
          },
        },
        tx,
      );

      return row;
    });

    await cancelWinnerOrderJobs(this.jobs, orderId);
    return toOrderView(updated);
  }

  // --- the deadline ---------------------------------------------------------

  /**
   * The `order.expire` job, at `dueAt`. The provider is asked first: a winner who paid
   * in the last minutes keeps the prize whatever the clock says here.
   */
  async expire(orderId: string): Promise<ExpiryOutcome> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw ApiError.notFound('Order');
    if (order.status !== OrderStatus.AWAITING_PAYMENT) {
      return { orderId, outcome: 'ALREADY_SETTLED' };
    }

    if (await this.paidAfterAll(order)) {
      this.logger.log(`Order ${orderId} was paid after all; the deadline is moot`);
      return { orderId, outcome: 'PAID' };
    }

    const forfeited = await this.forfeit(order);
    if (!forfeited) return { orderId, outcome: 'ALREADY_SETTLED' };

    this.events.emit(DomainEvent.ORDER_FORFEITED, {
      orderId,
      auctionId: order.auctionId,
      userId: order.userId,
    });

    return this.passItOn(order);
  }

  /** Ask the provider about any checkout on this order, and apply what it says. */
  private async paidAfterAll(order: Order): Promise<boolean> {
    if (!order.paymentId) return false;

    const payment = await this.prisma.payment.findUnique({ where: { id: order.paymentId } });
    if (!payment) return false;
    if (payment.status === PaymentStatus.PAID) return true;

    try {
      const outcome = await this.verification.verifyAndApply(payment, PaymentEventSource.VERIFY);
      // `applyVerifiedStatus` marks the order PAID in the same transaction.
      return outcome.status === PaymentStatus.PAID;
    } catch (error) {
      // An unreachable provider must not cost somebody their prize. The job retries.
      this.logger.warn(
        { orderId: order.id, err: error instanceof Error ? error.message : error },
        'Could not verify a winner payment at the deadline',
      );
      throw error;
    }
  }

  private async forfeit(order: Order): Promise<boolean> {
    const now = this.clock.now();

    return this.prisma.$transaction(async (tx) => {
      const result = await tx.order.updateMany({
        where: { id: order.id, status: OrderStatus.AWAITING_PAYMENT },
        data: { status: OrderStatus.FORFEITED },
      });
      if (result.count === 0) return false;

      await this.audit.record(
        {
          actorId: null,
          action: AuditAction.ORDER_FORFEITED,
          entityType: AuditEntity.ORDER,
          entityId: order.id,
          before: { status: OrderStatus.AWAITING_PAYMENT },
          after: {
            status: OrderStatus.FORFEITED,
            dueAt: order.dueAt.toISOString(),
            at: now.toISOString(),
          },
        },
        tx,
      );
      return true;
    });
  }

  /**
   * The prize passes to the next lowest unique bid, up to `WINNER_FALLBACK_MAX` times.
   *
   * Uniqueness is recomputed from the bids, not read from the old result: the bidders
   * who have forfeited join whoever was already ineligible, so nobody can be offered
   * the prize twice and a forfeiting winner cannot be their own fallback.
   */
  private async passItOn(order: Order): Promise<ExpiryOutcome> {
    const auction = await this.prisma.auction.findUniqueOrThrow({
      where: { id: order.auctionId },
    });
    const result = await this.prisma.auctionResult.findUnique({
      where: { auctionId: auction.id },
    });
    const maxFallbacks = this.config.get('WINNER_FALLBACK_MAX');

    if (!result || result.fallbackRank >= maxFallbacks) {
      return this.unclaimed(auction, order, result?.fallbackRank ?? 0, maxFallbacks);
    }

    const bids = await this.results.confirmedBids(this.prisma, auction.id);
    const ineligible = await this.results.ineligibleUserIds(this.prisma, bids);
    for (const userId of await this.forfeitingUserIds(auction.id)) ineligible.add(userId);

    const next = computeResult(bids, ineligible).winner;
    if (!next) return this.unclaimed(auction, order, result.fallbackRank, maxFallbacks);

    const now = this.clock.now();
    const dueAt = this.clock.plusHours(this.config.get('WINNER_PAYMENT_HOURS'), now);

    const fallbackOrder = await this.prisma.$transaction(async (tx) => {
      await tx.auctionResult.update({
        where: { auctionId: auction.id },
        data: {
          winningBidId: next.id,
          winnerUserId: next.userId,
          winningAmountSantim: next.amountSantim,
          fallbackRank: result.fallbackRank + 1,
        },
      });

      const created = await tx.order.create({
        data: winnerOrderFields(auction, next, dueAt),
      });

      await this.audit.record(
        {
          actorId: null,
          action: AuditAction.WINNER_FALLBACK,
          entityType: AuditEntity.AUCTION,
          entityId: auction.id,
          before: {
            winnerUserId: result.winnerUserId,
            winningAmountSantim: result.winningAmountSantim,
            fallbackRank: result.fallbackRank,
          },
          after: {
            winnerUserId: next.userId,
            winningAmountSantim: next.amountSantim,
            fallbackRank: result.fallbackRank + 1,
            orderId: created.id,
          },
        },
        tx,
      );

      return created;
    });

    await scheduleWinnerOrderJobs(this.jobs, fallbackOrder, now);

    this.events.emit(DomainEvent.WINNER_CHANGED, {
      auctionId: auction.id,
      orderId: fallbackOrder.id,
      userId: next.userId,
      winningAmountSantim: next.amountSantim,
      fallbackRank: result.fallbackRank + 1,
      dueAt: dueAt.toISOString(),
    });

    this.logger.log(
      `Auction ${auction.slug}: the prize passes to the bid at ${next.amountSantim} santim` +
        ` (fallback ${result.fallbackRank + 1} of ${maxFallbacks})`,
    );

    return {
      orderId: order.id,
      outcome: 'FORFEITED',
      fallbackOrderId: fallbackOrder.id,
      auctionStatus: auction.status,
    };
  }

  /** Nobody paid and nobody else may be offered it: the prize goes unclaimed. */
  private async unclaimed(
    auction: Auction,
    order: Order,
    fallbackRank: number,
    maxFallbacks: number,
  ): Promise<ExpiryOutcome> {
    await this.prisma.$transaction(async (tx) => {
      await tx.auction.updateMany({
        where: { id: auction.id, status: { in: ['RESULTED', 'CLOSED'] } },
        data: { status: 'UNCLAIMED' },
      });

      await this.audit.record(
        {
          actorId: null,
          action: AuditAction.AUCTION_UNCLAIMED,
          entityType: AuditEntity.AUCTION,
          entityId: auction.id,
          before: { status: auction.status },
          after: { status: 'UNCLAIMED', fallbackRank, maxFallbacks, orderId: order.id },
        },
        tx,
      );
    });

    this.events.emit(DomainEvent.AUCTION_UNCLAIMED, {
      auctionId: auction.id,
      orderId: order.id,
      fallbackRank,
    });

    this.logger.log(`Auction ${auction.slug} is UNCLAIMED after ${fallbackRank} fallbacks`);
    return { orderId: order.id, outcome: 'FORFEITED', auctionStatus: 'UNCLAIMED' };
  }

  /** Everyone who has already been offered this prize and let the deadline pass. */
  private async forfeitingUserIds(auctionId: string): Promise<string[]> {
    const forfeited = await this.prisma.order.findMany({
      where: { auctionId, status: OrderStatus.FORFEITED },
      select: { userId: true },
    });
    return forfeited.map((row) => row.userId);
  }

  // --- internals ------------------------------------------------------------

  private async requireOwned(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order || order.userId !== userId) throw ApiError.notFound('Order');
    return order;
  }
}

function missingDeliveryFields(order: {
  recipientName: string | null;
  recipientPhone: string | null;
  city: string | null;
  subCity: string | null;
  addressLine: string | null;
}): string[] {
  return (['recipientName', 'recipientPhone', 'city', 'subCity', 'addressLine'] as const).filter(
    (field) => !order[field],
  );
}
