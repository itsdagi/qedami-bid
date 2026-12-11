import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type Auction, type Bid, type Order, type Payment, type User } from '@prisma/client';
import { v7 as uuidv7 } from 'uuid';
import {
  ErrorCode,
  PaymentPurpose,
  PaymentStatus,
  type PaymentMethod,
  type Provider,
} from '@qedami/shared';
import { API_PREFIX } from '../../common/api.constants';
import { buildPage, pageSize, type Page } from '../../common/pagination';
import { Clock } from '../../common/clock';
import { DomainEvent, DomainEvents } from '../../common/domain-events';
import { ApiError } from '../../common/errors/api-error';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { JobsService, JobType, uniqueKeyFor } from '../jobs';
import {
  PaymentEventSource,
  PaymentVerificationService,
  FailureReason,
  isSettled,
} from './payment-verification.service';
import {
  toAdminPaymentDetail,
  toAdminPaymentView,
  toCheckoutView,
  toPaymentView,
  type AdminPaymentDetail,
  type AdminPaymentView,
  type CheckoutView,
  type PaymentView,
} from './payment.view';
import { PaymentProviderError } from './providers/payment-provider';
import { ProviderRegistry, slugFor } from './providers/provider-registry.service';

/** Payments with no answer for this long are verified again from cron. */
export const RECONCILE_EVERY_SECONDS = 300;
/** How old a `PENDING` payment must be before reconciliation bothers with it. */
export const RECONCILE_MIN_AGE_SECONDS = 120;
/** Most payments one reconciliation pass verifies, so a backlog cannot eat the minute. */
export const RECONCILE_BATCH = 50;
/** `SystemState` key holding the last reconciliation. */
export const RECONCILE_KEY = 'payments.reconcile.lastRun';

/** Staff reads join the payer, so a support call does not need a second lookup. */
const ADMIN_PAYMENT_INCLUDE = {
  bids: true,
  user: { select: { id: true, phone: true, fullName: true } },
} as const;

export interface OrderPaymentInput {
  user: Pick<User, 'id' | 'phone' | 'fullName'>;
  order: Pick<Order, 'id' | 'totalSantim' | 'dueAt'>;
  /** For the line the wallet shows the payer. */
  auctionTitle: string;
  method?: PaymentMethod;
  provider?: Provider;
}

export interface EntryFeeInput {
  user: Pick<User, 'id' | 'phone' | 'fullName'>;
  auction: Auction;
  amountsSantim: number[];
  method?: PaymentMethod;
  provider?: Provider;
  /** From the `Idempotency-Key` header: a repeat returns the first checkout. */
  idempotencyKey?: string;
}

/**
 * Payments: create a checkout, keep asking the provider until it has an answer, and
 * expire what was never paid. Confirming a payment is `PaymentVerificationService`'s
 * job; everything that surrounds it is here.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProviderRegistry,
    private readonly verification: PaymentVerificationService,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    private readonly events: DomainEvents,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  // --- reads ----------------------------------------------------------------

  /** `GET /payments/:id`. Only the user who owns it may look. */
  async findForOwner(paymentId: string, userId: string): Promise<PaymentView> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { bids: true },
    });
    if (!payment) throw ApiError.notFound('Payment');
    // Not 403: a stranger learns nothing about what does or does not exist.
    if (payment.userId !== userId) throw ApiError.notFound('Payment');

    return toPaymentView(payment);
  }

  async findByTxRef(txRef: string): Promise<Payment | null> {
    return this.prisma.payment.findUnique({ where: { txRef } });
  }

  /**
   * The checkout an `Idempotency-Key` already bought, if any. Scoped to the caller:
   * somebody else's key must never hand out somebody else's checkout URL.
   *
   * B6 looks this up before running its bid checks, because the first attempt's own
   * bids would otherwise look like a clash with the retry.
   */
  async findCheckoutByIdempotencyKey(
    idempotencyKey: string,
    userId: string,
  ): Promise<CheckoutView | null> {
    const payment = await this.prisma.payment.findUnique({
      where: { idempotencyKey: idempotencyKeyFor(userId, idempotencyKey) },
      include: { bids: true },
    });
    if (!payment || payment.userId !== userId) return null;
    return toCheckoutView(payment);
  }

  // --- creating a checkout --------------------------------------------------

  /**
   * One payment for every amount the bidder picked. The rows are written first and the
   * provider is called afterwards, so a provider that times out leaves a payment we can
   * see and expire rather than money we cannot account for.
   *
   * B6 calls this once its eight checks pass.
   */
  async createEntryFeePayment(input: EntryFeeInput): Promise<CheckoutView> {
    const { user, auction, amountsSantim } = input;

    if (amountsSantim.length === 0) {
      throw ApiError.validation('Pick at least one amount to bid');
    }

    if (input.idempotencyKey) {
      // A retried request is the same request: same payment, same checkout URL.
      const existing = await this.findCheckoutByIdempotencyKey(input.idempotencyKey, user.id);
      if (existing) return existing;
    }

    const provider = input.provider ? this.registry.require(input.provider) : this.registry.default;
    const now = this.clock.now();
    const txRef = newTxRef();
    const totalSantim = auction.entryFeeSantim * amountsSantim.length;
    const expiresAt = this.checkoutExpiry(auction, now);

    const created = await this.insertPayment({
      input,
      provider: provider.code,
      txRef,
      totalSantim,
      expiresAt,
    });

    // Enqueued before the provider is called: whatever happens next, this payment
    // has a deadline and something will come and settle it.
    await this.jobs.enqueue(
      JobType.PAYMENT_EXPIRE,
      { paymentId: created.id },
      { runAt: expiresAt, uniqueKey: uniqueKeyFor(JobType.PAYMENT_EXPIRE, created.id) },
    );

    try {
      const checkout = await provider.createCheckout({
        txRef,
        amountSantim: totalSantim,
        phone: user.phone,
        fullName: user.fullName,
        description: `Entry fee — ${auction.titleEn}`,
        returnUrl: this.returnUrl(provider.code),
        callbackUrl: this.callbackUrl(provider.code),
        method: input.method,
      });

      const payment = await this.prisma.payment.update({
        where: { id: created.id },
        data: {
          status: PaymentStatus.PENDING,
          checkoutUrl: checkout.checkoutUrl,
          providerTxId: checkout.providerTxId ?? null,
        },
        include: { bids: true },
      });

      return toCheckoutView(payment);
    } catch (error) {
      await this.failUnstarted(created.id, error);
      throw new ApiError(
        ErrorCode.PAYMENT_PROVIDER_ERROR,
        'The payment provider could not be reached. Nothing was charged; please try again.',
        { provider: provider.code },
      );
    }
  }

  /**
   * The winner's checkout (B9): the winning amount plus delivery, in one `WINNER_ORDER`
   * payment. No bids are involved, and spending limits deliberately do not apply — this
   * is the prize they have already won, not a new bet.
   *
   * `expiresAt` never outlives the deadline to pay, so an abandoned checkout cannot sit
   * open past the point where the prize has already passed to somebody else.
   */
  async createOrderPayment(input: OrderPaymentInput): Promise<{
    paymentId: string;
    checkoutUrl: string;
    expiresAt: string;
  }> {
    const { user, order } = input;
    const provider = input.provider ? this.registry.require(input.provider) : this.registry.default;
    const now = this.clock.now();
    const txRef = newTxRef();
    const window = this.clock.plusMinutes(this.config.get('PAYMENT_WINDOW_MINUTES'), now);
    const expiresAt = window < order.dueAt ? window : order.dueAt;

    const created = await this.prisma.payment.create({
      data: {
        userId: user.id,
        purpose: PaymentPurpose.WINNER_ORDER,
        provider: provider.code,
        amountSantim: order.totalSantim,
        status: PaymentStatus.CREATED,
        txRef,
        expiresAt,
      },
    });

    await this.jobs.enqueue(
      JobType.PAYMENT_EXPIRE,
      { paymentId: created.id },
      { runAt: expiresAt, uniqueKey: uniqueKeyFor(JobType.PAYMENT_EXPIRE, created.id) },
    );

    try {
      const checkout = await provider.createCheckout({
        txRef,
        amountSantim: order.totalSantim,
        phone: user.phone,
        fullName: user.fullName,
        description: `Prize and delivery — ${input.auctionTitle}`,
        returnUrl: this.returnUrl(provider.code),
        callbackUrl: this.callbackUrl(provider.code),
        method: input.method,
      });

      const payment = await this.prisma.payment.update({
        where: { id: created.id },
        data: {
          status: PaymentStatus.PENDING,
          checkoutUrl: checkout.checkoutUrl,
          providerTxId: checkout.providerTxId ?? null,
        },
      });

      return {
        paymentId: payment.id,
        checkoutUrl: payment.checkoutUrl as string,
        expiresAt: payment.expiresAt.toISOString(),
      };
    } catch (error) {
      await this.failUnstarted(created.id, error);
      throw new ApiError(
        ErrorCode.PAYMENT_PROVIDER_ERROR,
        'The payment provider could not be reached. Nothing was charged; please try again.',
        { provider: provider.code },
      );
    }
  }

  /** `expiresAt = min(now + window, closesAt)`: a checkout never outlives its auction. */
  private checkoutExpiry(auction: Auction, now: Date): Date {
    const window = this.clock.plusMinutes(this.config.get('PAYMENT_WINDOW_MINUTES'), now);
    return window < auction.closesAt ? window : auction.closesAt;
  }

  /** The payment and its pending bids in one transaction, or neither of them. */
  private async insertPayment(args: {
    input: EntryFeeInput;
    provider: Provider;
    txRef: string;
    totalSantim: number;
    expiresAt: Date;
  }): Promise<Payment & { bids: Bid[] }> {
    const { input, provider, txRef, totalSantim, expiresAt } = args;

    try {
      return await this.prisma.payment.create({
        data: {
          userId: input.user.id,
          purpose: PaymentPurpose.ENTRY_FEE,
          provider,
          amountSantim: totalSantim,
          status: PaymentStatus.CREATED,
          txRef,
          expiresAt,
          idempotencyKey: input.idempotencyKey
            ? idempotencyKeyFor(input.user.id, input.idempotencyKey)
            : null,
          bids: {
            create: input.amountsSantim.map((amountSantim) => ({
              auctionId: input.auction.id,
              userId: input.user.id,
              amountSantim,
            })),
          },
        },
        include: { bids: true },
      });
    } catch (error) {
      throw translateBidClash(error, args.input.amountsSantim);
    }
  }

  /**
   * The provider never gave us a checkout, so nothing can arrive for this payment.
   * Fail it and free the amounts straight away instead of waiting for the expiry job.
   */
  private async failUnstarted(paymentId: string, error: unknown): Promise<void> {
    const reason =
      error instanceof PaymentProviderError
        ? `${error.provider}: ${error.message}`
        : String(error instanceof Error ? error.message : error);

    this.logger.error({ paymentId, err: reason }, 'Checkout could not be created');

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: paymentId },
        data: { status: PaymentStatus.FAILED, failureReason: FailureReason.PROVIDER_ERROR },
      });
      await tx.bid.updateMany({
        where: { paymentId, status: 'PENDING_PAYMENT' },
        data: { status: 'EXPIRED' },
      });
    });

    await this.jobs.cancel(uniqueKeyFor(JobType.PAYMENT_EXPIRE, paymentId));
    await this.verification.recordEvent(paymentId, PaymentEventSource.VERIFY, {
      checkoutFailed: true,
      error: reason,
    });
  }

  // --- expiry, reconciliation and refunds -----------------------------------

  /**
   * The `payment.expire` job. It asks the provider first: a wallet that took the money
   * seconds before the deadline must not have its bids thrown away.
   */
  async expire(
    paymentId: string,
    /** The bidder who cancelled, when it was not the deadline that did it. */
    actorId: string | null = null,
  ): Promise<{ expired: boolean; status: string }> {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw ApiError.notFound('Payment');
    if (isSettled(payment.status)) return { expired: false, status: payment.status };

    const outcome = await this.verification.verifyAndApply(payment, PaymentEventSource.VERIFY);
    if (outcome.changed) return { expired: false, status: outcome.status };

    const now = this.clock.now();
    const expired = await this.prisma.$transaction(async (tx) => {
      const result = await tx.payment.updateMany({
        where: { id: paymentId, status: { in: [PaymentStatus.CREATED, PaymentStatus.PENDING] } },
        data: { status: PaymentStatus.EXPIRED },
      });
      if (result.count === 0) return false;

      await tx.bid.updateMany({
        where: { paymentId, status: 'PENDING_PAYMENT' },
        data: { status: 'EXPIRED' },
      });
      await this.audit.record(
        {
          actorId,
          action: AuditAction.PAYMENT_EXPIRED,
          entityType: AuditEntity.PAYMENT,
          entityId: paymentId,
          before: { status: payment.status },
          after: { status: PaymentStatus.EXPIRED, at: now.toISOString() },
        },
        tx,
      );
      return true;
    });

    if (expired) {
      this.events.emit(DomainEvent.PAYMENT_EXPIRED, {
        paymentId,
        userId: payment.userId,
        amountSantim: payment.amountSantim,
      });
    }

    return { expired, status: expired ? PaymentStatus.EXPIRED : payment.status };
  }

  /**
   * `POST /payments/:id/cancel` (B6): the bidder gave up on a checkout. The provider is
   * asked first — somebody who paid and then pressed cancel keeps their bids — and only
   * an unpaid checkout is expired, which frees those amounts to be bid again.
   */
  async cancelIfUnpaid(paymentId: string, userId: string): Promise<PaymentView> {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    // 404 either way: whose payment this is, is not a stranger's business.
    if (!payment || payment.userId !== userId) throw ApiError.notFound('Payment');

    if (!isSettled(payment.status)) {
      await this.expire(paymentId, userId);
      // The deadline no longer matters, whichever way it went.
      await this.jobs.cancel(uniqueKeyFor(JobType.PAYMENT_EXPIRE, paymentId));
    }

    return this.findForOwner(paymentId, userId);
  }

  /**
   * Every five minutes, verify the payments nobody has heard about. This is what makes
   * a lost webhook a delay rather than a lost bid.
   */
  async reconcile(): Promise<{ checked: number; settled: number }> {
    const cutoff = this.clock.plusSeconds(-RECONCILE_MIN_AGE_SECONDS);

    const stale = await this.prisma.payment.findMany({
      where: {
        status: { in: [PaymentStatus.CREATED, PaymentStatus.PENDING] },
        createdAt: { lte: cutoff },
      },
      orderBy: { createdAt: 'asc' },
      take: RECONCILE_BATCH,
    });

    let settled = 0;
    for (const payment of stale) {
      try {
        const outcome = await this.verification.verifyAndApply(payment, PaymentEventSource.VERIFY);
        if (outcome.changed) settled += 1;
      } catch (error) {
        // One unreachable provider must not stop the rest of the batch.
        this.logger.warn(
          { paymentId: payment.id, err: error instanceof Error ? error.message : error },
          'Reconciliation could not verify a payment',
        );
      }
    }

    if (stale.length > 0) {
      this.logger.log(`Reconciled ${stale.length} payments; ${settled} changed`);
    }
    return { checked: stale.length, settled };
  }

  /**
   * The `payment.refund` job. Where the provider has a refund API we call it and the
   * payment becomes `REFUNDED`; where it has none — Chapa today — the payment waits in
   * `REFUND_PENDING` for the admin refunds queue (B12) to record a manual reference.
   */
  async refund(paymentId: string, reason: string): Promise<{ status: string; refundRef?: string }> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { bids: true },
    });
    if (!payment) throw ApiError.notFound('Payment');
    if (payment.status === PaymentStatus.REFUNDED) {
      return { status: payment.status };
    }
    if (payment.status !== PaymentStatus.PAID && payment.status !== PaymentStatus.REFUND_PENDING) {
      // Nothing was ever taken, so there is nothing to give back.
      return { status: payment.status };
    }

    if (payment.status === PaymentStatus.PAID) {
      await this.prisma.payment.updateMany({
        where: { id: paymentId, status: PaymentStatus.PAID },
        data: { status: PaymentStatus.REFUND_PENDING },
      });
    }

    const provider = this.registry.require(payment.provider);
    if (!provider.refund) {
      this.logger.warn(
        `${payment.provider} has no refund API; payment ${payment.txRef} waits for a manual refund`,
      );
      await this.audit.record({
        actorId: null,
        action: AuditAction.PAYMENT_REFUND_PENDING,
        entityType: AuditEntity.PAYMENT,
        entityId: paymentId,
        after: { reason, manual: true },
      });
      return { status: PaymentStatus.REFUND_PENDING };
    }

    const { refundRef } = await provider.refund({
      txRef: payment.txRef,
      amountSantim: payment.amountSantim,
      reason,
    });

    await this.settleRefund(payment, reason, refundRef);
    this.events.emit(DomainEvent.PAYMENT_REFUNDED, {
      paymentId,
      userId: payment.userId,
      amountSantim: payment.amountSantim,
      reason,
    });

    return { status: PaymentStatus.REFUNDED, refundRef };
  }

  /**
   * B12's refunds queue: an admin has moved the money by hand — Chapa has no refund
   * API — and is recording the bank or wallet reference for it. Everything the
   * automatic path does then follows, including the `payment.refunded` event that
   * tells the user, so a manual refund is not a quieter refund.
   */
  async recordManualRefund(
    paymentId: string,
    input: { reference: string; note?: string },
    actorId: string,
  ): Promise<AdminPaymentDetail> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { bids: true },
    });
    if (!payment) throw ApiError.notFound('Payment');

    if (payment.status !== PaymentStatus.REFUND_PENDING) {
      throw new ApiError(
        ErrorCode.FORBIDDEN,
        `Only a payment waiting for a refund can be marked refunded; this one is ${payment.status}`,
        { status: payment.status },
      );
    }

    const reason = input.note ? `manual refund: ${input.note}` : 'manual refund';
    await this.settleRefund(payment, reason, input.reference, actorId);

    this.events.emit(DomainEvent.PAYMENT_REFUNDED, {
      paymentId,
      userId: payment.userId,
      amountSantim: payment.amountSantim,
      reason,
    });

    return this.adminFind(paymentId);
  }

  /**
   * Mark the money returned. Bids that were still `CONFIRMED` — a cancelled auction's —
   * become `REFUNDED` and give their counters back, so B8's totals keep matching `Bid`.
   */
  private async settleRefund(
    payment: Payment & { bids: Bid[] },
    reason: string,
    refundRef: string,
    actorId: string | null = null,
  ): Promise<void> {
    const confirmed = payment.bids.filter((bid) => bid.status === 'CONFIRMED');

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: PaymentStatus.REFUNDED },
      });
      await tx.bid.updateMany({
        where: { paymentId: payment.id, status: { in: ['CONFIRMED', 'LATE'] } },
        data: { status: 'REFUNDED' },
      });

      if (confirmed.length > 0) {
        await this.verification.bumpCounters(
          tx,
          confirmed[0].auctionId,
          payment.userId,
          confirmed,
          -1,
        );
      }

      await this.audit.record(
        {
          actorId,
          action: AuditAction.PAYMENT_REFUNDED,
          entityType: AuditEntity.PAYMENT,
          entityId: payment.id,
          before: { status: payment.status },
          after: { status: PaymentStatus.REFUNDED, reason, refundRef },
        },
        tx,
      );
    });

    await this.verification.recordEvent(payment.id, PaymentEventSource.ADMIN, {
      refundRef,
      reason,
    });
  }

  // --- staff ----------------------------------------------------------------

  /** `GET /admin/payments`, newest first, optionally narrowed by status and provider. */
  async adminList(
    filters: { status?: PaymentStatus; provider?: Provider },
    cursor?: string,
    limit?: number,
  ): Promise<Page<AdminPaymentView>> {
    const take = pageSize(limit);

    const rows = await this.prisma.payment.findMany({
      where: {
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.provider ? { provider: filters.provider } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: ADMIN_PAYMENT_INCLUDE,
    });

    const page = buildPage(rows, take);
    return { data: page.data.map(toAdminPaymentView), meta: page.meta };
  }

  /** `GET /admin/payments/:id`, with every callback and verify answer it has seen. */
  async adminFind(paymentId: string): Promise<AdminPaymentDetail> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        ...ADMIN_PAYMENT_INCLUDE,
        events: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!payment) throw ApiError.notFound('Payment');
    return toAdminPaymentDetail(payment);
  }

  /** Every payment waiting for somebody to move the money by hand. Oldest first. */
  async refundQueue(cursor?: string, limit?: number): Promise<Page<AdminPaymentView>> {
    const take = pageSize(limit);

    const rows = await this.prisma.payment.findMany({
      where: { status: PaymentStatus.REFUND_PENDING },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: ADMIN_PAYMENT_INCLUDE,
    });

    const page = buildPage(rows, take);
    return { data: page.data.map(toAdminPaymentView), meta: page.meta };
  }

  /**
   * "Ask the provider again." Support's answer to "I paid and nothing happened": the
   * same verify call the webhook triggers, prompted by a person instead. It cannot
   * invent a payment — the provider's answer is still the only thing believed.
   */
  async verifyNow(paymentId: string, actorId: string): Promise<AdminPaymentDetail> {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw ApiError.notFound('Payment');

    await this.audit.record({
      actorId,
      action: AuditAction.PAYMENT_VERIFY_REQUESTED,
      entityType: AuditEntity.PAYMENT,
      entityId: paymentId,
      before: { status: payment.status },
    });

    try {
      await this.verification.verifyAndApply(payment, PaymentEventSource.ADMIN);
    } catch (error) {
      // A provider that is down must not look like a missing payment: hand back what
      // we have and say the asking failed.
      this.logger.error({ err: error, paymentId }, 'Staff verify call failed');
      throw new ApiError(
        ErrorCode.PAYMENT_PROVIDER_ERROR,
        'The provider could not be reached. The payment is unchanged.',
      );
    }

    return this.adminFind(paymentId);
  }

  // --- callbacks ------------------------------------------------------------

  /**
   * A provider callback. The signature is checked against the exact bytes, the body is
   * filed as a `PaymentEvent`, and then the provider's own verify API decides what
   * actually happened — the callback's own claims are never believed.
   */
  async handleWebhook(
    providerSlug: string,
    headers: Record<string, string>,
    rawBody: Buffer,
  ): Promise<{ received: true; known: boolean; status?: string }> {
    const provider = this.registry.requireBySlug(providerSlug);
    const txRef = provider.extractWebhookTxRef(headers, rawBody);

    const payment = await this.findByTxRef(txRef);
    if (!payment) {
      // 200 all the same: retries cannot conjure a payment we have no record of.
      this.logger.warn(`Callback from ${provider.code} for unknown reference ${txRef}`);
      return { received: true, known: false };
    }

    await this.verification.recordEvent(
      payment.id,
      PaymentEventSource.WEBHOOK,
      readJson(rawBody),
    );

    const outcome = await this.verification.verifyAndApply(payment, PaymentEventSource.WEBHOOK);
    return { received: true, known: true, status: outcome.status };
  }

  /**
   * Where the wallet sends the bidder back. Verifies too, because this is often the
   * first news we get, then hands the browser to the web app's result page.
   */
  async handleReturn(providerSlug: string, txRef?: string): Promise<string> {
    this.registry.requireBySlug(providerSlug);

    const payment = txRef
      ? await this.prisma.payment.findUnique({
          where: { txRef },
          include: { user: { select: { language: true } } },
        })
      : null;

    if (!payment) return this.resultUrl('am', null);

    try {
      await this.verification.verifyAndApply(payment, PaymentEventSource.RETURN);
    } catch (error) {
      // The bidder still gets their page; reconciliation will settle the payment.
      this.logger.warn(
        { paymentId: payment.id, err: error instanceof Error ? error.message : error },
        'Verify failed while handling a provider return',
      );
    }

    return this.resultUrl(payment.user.language, payment.id);
  }

  private resultUrl(language: string, paymentId: string | null): string {
    const base = `${this.config.get('APP_URL').replace(/\/+$/, '')}/${language}/payment/result`;
    return paymentId ? `${base}?paymentId=${encodeURIComponent(paymentId)}` : `${base}?status=unknown`;
  }

  // --- URLs -----------------------------------------------------------------

  private returnUrl(provider: Provider): string {
    return `${this.apiBase()}/payments/return/${slugFor(provider)}`;
  }

  private callbackUrl(provider: Provider): string {
    return `${this.apiBase()}/payments/webhooks/${slugFor(provider)}`;
  }

  private apiBase(): string {
    return `${this.config.get('API_URL').replace(/\/+$/, '')}/${API_PREFIX}`;
  }
}

function readJson(rawBody: Buffer): unknown {
  try {
    return JSON.parse(rawBody.toString('utf8') || '{}');
  } catch {
    return { unparsed: rawBody.toString('utf8').slice(0, 2000) };
  }
}

/**
 * `Payment.idempotencyKey` is unique across the table, but the key itself comes from a
 * client. Storing it under the user makes a collision between two bidders who happened
 * to generate the same key impossible, and a key can never hand out somebody else's
 * checkout.
 */
export function idempotencyKeyFor(userId: string, key: string): string {
  return `${userId}:${key}`;
}

/** `LUB-0193…`: our reference, sortable by creation time like every other id here. */
export function newTxRef(): string {
  return `LUB-${uuidv7().replace(/-/g, '').toUpperCase()}`;
}

/**
 * The partial unique index `bid_user_amount_live` is what stops two parallel requests
 * taking the same amount for the same user. Postgres 23505 becomes the 409 the bidder
 * can act on.
 */
function translateBidClash(error: unknown, amounts: number[]): unknown {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    return new ApiError(
      ErrorCode.BID_DUPLICATE_AMOUNT,
      'You already have a live bid at one of those amounts',
      { amounts },
    );
  }
  return error;
}
