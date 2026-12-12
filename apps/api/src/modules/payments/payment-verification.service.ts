import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type Bid, type Payment } from '@prisma/client';
import {
  FraudSignal,
  PaymentPurpose,
  PaymentStatus,
  SETTLED_PAYMENT_STATUSES,
  maskPhone,
} from '@qedami/shared';
import { Clock } from '../../common/clock';
import { DomainEvent, DomainEvents } from '../../common/domain-events';
import { ApiError } from '../../common/errors/api-error';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { JobsService, JobType, uniqueKeyFor } from '../jobs';
import { LiveCountersService } from '../live/live-counters.service';
import { FraudService } from '../fraud/fraud.service';
import { ProviderRegistry } from './providers/provider-registry.service';
import type { VerifyResult } from './providers/payment-provider';

/** Where a verify answer came from. Kept on every `PaymentEvent` row. */
export const PaymentEventSource = {
  WEBHOOK: 'WEBHOOK',
  VERIFY: 'VERIFY',
  RETURN: 'RETURN',
  ADMIN: 'ADMIN',
} as const;
export type PaymentEventSource = (typeof PaymentEventSource)[keyof typeof PaymentEventSource];

/** Why a payment was marked `FAILED`. Stored in `Payment.failureReason`. */
export const FailureReason = {
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  PROVIDER_FAILED: 'PROVIDER_FAILED',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
} as const;
export type FailureReason = (typeof FailureReason)[keyof typeof FailureReason];

export interface ApplyOutcome {
  paymentId: string;
  status: PaymentStatus;
  /** False when the payment was already settled, or the provider still says "pending". */
  changed: boolean;
  bidsConfirmed: number;
  bidsLate: number;
  /** The money arrived after the auction closed: bids are `LATE` and a refund is queued. */
  late: boolean;
  failureReason?: FailureReason;
}

type Tx = Prisma.TransactionClient;

/**
 * The one place a payment becomes `PAID`.
 *
 * A callback is never believed: it only says "ask the provider again". Everything here
 * runs inside one transaction that starts by locking the payment row, so three copies
 * of the same webhook confirm the bids once, and the bid counters B8 reads can only
 * ever match the bids themselves.
 */
@Injectable()
export class PaymentVerificationService {
  private readonly logger = new Logger(PaymentVerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProviderRegistry,
    private readonly counters: LiveCountersService,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    private readonly fraud: FraudService,
    private readonly events: DomainEvents,
    private readonly clock: Clock,
  ) {}

  /**
   * Ask the provider what it knows, record the answer, then apply it. The answer is
   * always filed as a `VERIFY` event — `source` says what prompted the question, which
   * is a different thing from what the provider said.
   */
  async verifyAndApply(payment: Payment, source: PaymentEventSource): Promise<ApplyOutcome> {
    const provider = this.registry.require(payment.provider);
    const verified = await provider.verify(payment.txRef);

    await this.recordEvent(payment.id, PaymentEventSource.VERIFY, {
      prompt: source,
      ...verified,
      paidAt: verified.paidAt?.toISOString(),
      payerPhone: verified.payerPhone ? maskPhone(verified.payerPhone) : undefined,
    });

    return this.applyVerifiedStatus(payment.id, verified, source);
  }

  /**
   * Apply what the provider said. Safe to call again with the same answer, and safe
   * to call from two processes at once.
   */
  async applyVerifiedStatus(
    paymentId: string,
    verified: VerifyResult,
    source: PaymentEventSource = PaymentEventSource.VERIFY,
  ): Promise<ApplyOutcome> {
    const outcome = await this.prisma.$transaction((tx) => this.apply(tx, paymentId, verified));

    await this.afterCommit(outcome, source);
    return outcome;
  }

  // --- the transaction ------------------------------------------------------

  private async apply(tx: Tx, paymentId: string, verified: VerifyResult): Promise<ApplyOutcome> {
    await lockPayment(tx, paymentId);

    const payment = await tx.payment.findUnique({
      where: { id: paymentId },
      include: { bids: true },
    });
    if (!payment) throw ApiError.notFound('Payment');

    const unchanged = (): ApplyOutcome => ({
      paymentId,
      status: payment.status,
      changed: false,
      bidsConfirmed: 0,
      bidsLate: 0,
      late: false,
    });

    // An expired payment the provider now reports paid is still worth settling: the
    // bids become LATE and the money goes back. Everything else already has an answer.
    const revivingExpired =
      payment.status === PaymentStatus.EXPIRED && verified.status === 'PAID';
    if (isSettled(payment.status) && !revivingExpired) return unchanged();

    if (verified.status === 'PENDING') return unchanged();
    if (verified.status === 'FAILED') {
      return this.markFailed(tx, payment, FailureReason.PROVIDER_FAILED);
    }

    // The provider's own figure must match ours to the santim, or no bid is confirmed.
    if (
      verified.amountSantim !== undefined &&
      verified.amountSantim !== payment.amountSantim
    ) {
      this.logger.error(
        {
          paymentId,
          txRef: payment.txRef,
          expectedSantim: payment.amountSantim,
          reportedSantim: verified.amountSantim,
        },
        'Payment amount mismatch; refusing to confirm',
      );
      return this.markFailed(tx, payment, FailureReason.AMOUNT_MISMATCH, {
        expectedSantim: payment.amountSantim,
        reportedSantim: verified.amountSantim,
      });
    }

    return this.markPaid(tx, payment, verified);
  }

  private async markFailed(
    tx: Tx,
    payment: Payment & { bids: Bid[] },
    reason: FailureReason,
    details?: Record<string, unknown>,
  ): Promise<ApplyOutcome> {
    await tx.payment.update({
      where: { id: payment.id },
      data: { status: PaymentStatus.FAILED, failureReason: reason },
    });

    // The bids never counted; expiring them frees those amounts for the user again.
    await tx.bid.updateMany({
      where: { paymentId: payment.id, status: 'PENDING_PAYMENT' },
      data: { status: 'EXPIRED' },
    });

    await this.audit.record(
      {
        actorId: null,
        action:
          reason === FailureReason.AMOUNT_MISMATCH
            ? AuditAction.PAYMENT_AMOUNT_MISMATCH
            : AuditAction.PAYMENT_FAILED,
        entityType: AuditEntity.PAYMENT,
        entityId: payment.id,
        before: { status: payment.status },
        after: { status: PaymentStatus.FAILED, failureReason: reason, ...details },
      },
      tx,
    );

    // B13: a provider figure that never matched ours is a HIGH signal, filed in the
    // same transaction as the failure so the two cannot come apart.
    if (reason === FailureReason.AMOUNT_MISMATCH) {
      await this.fraud.raise(
        {
          userId: payment.userId,
          signal: FraudSignal.PAYMENT_MISMATCH,
          details: { paymentId: payment.id, ...details },
        },
        tx,
      );
    }

    return {
      paymentId: payment.id,
      status: PaymentStatus.FAILED,
      changed: true,
      bidsConfirmed: 0,
      bidsLate: 0,
      late: false,
      failureReason: reason,
    };
  }

  private async markPaid(
    tx: Tx,
    payment: Payment & { bids: Bid[] },
    verified: VerifyResult,
  ): Promise<ApplyOutcome> {
    const paidAt = verified.paidAt ?? this.clock.now();

    const settlement =
      payment.purpose === PaymentPurpose.ENTRY_FEE
        ? await this.settleEntryFee(tx, payment, paidAt)
        : await this.settleOrderPayment(tx, payment);

    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: settlement.status,
        paidAt,
        providerTxId: verified.providerTxId ?? payment.providerTxId,
        payerPhone: verified.payerPhone ?? payment.payerPhone,
        failureReason: null,
      },
    });

    await this.audit.record(
      {
        actorId: null,
        action: settlement.late ? AuditAction.PAYMENT_REFUND_PENDING : AuditAction.PAYMENT_PAID,
        entityType: AuditEntity.PAYMENT,
        entityId: payment.id,
        before: { status: payment.status },
        after: {
          status: settlement.status,
          paidAt: paidAt.toISOString(),
          bidsConfirmed: settlement.confirmed,
          bidsLate: settlement.lateCount,
        },
      },
      tx,
    );

    return {
      paymentId: payment.id,
      status: settlement.status,
      changed: true,
      bidsConfirmed: settlement.confirmed,
      bidsLate: settlement.lateCount,
      late: settlement.late,
    };
  }

  /**
   * A winner's payment (B9). The order it belongs to becomes `PAID` in this same
   * transaction: a paid order that still says `AWAITING_PAYMENT` would be forfeited at
   * the deadline, and the money would have to be given back for nothing.
   *
   * Unlike an entry fee there is no cut-off. Somebody who paid at all keeps the prize,
   * even if the news reaches us after `dueAt`.
   */
  private async settleOrderPayment(
    tx: Tx,
    payment: Payment,
  ): Promise<{
    status: PaymentStatus;
    late: boolean;
    confirmed: number;
    lateCount: number;
  }> {
    await tx.order.updateMany({
      where: { paymentId: payment.id, status: 'AWAITING_PAYMENT' },
      data: { status: 'PAID' },
    });

    return { status: PaymentStatus.PAID, late: false, confirmed: 0, lateCount: 0 };
  }

  /**
   * Entry fees are only good while the auction is still taking bids. Money that lands
   * after the close is refunded rather than kept — the bid can no longer be fair.
   */
  private async settleEntryFee(
    tx: Tx,
    payment: Payment & { bids: Bid[] },
    paidAt: Date,
  ): Promise<{
    status: PaymentStatus;
    late: boolean;
    confirmed: number;
    lateCount: number;
  }> {
    const pending = payment.bids.filter((bid) => bid.status === 'PENDING_PAYMENT');

    if (pending.length === 0) {
      // Money for bids that are no longer live — an expired checkout the wallet
      // settled afterwards. Nothing can be confirmed, so it goes back.
      return payment.bids.some((bid) => bid.status === 'CONFIRMED')
        ? { status: PaymentStatus.PAID, late: false, confirmed: 0, lateCount: 0 }
        : { status: PaymentStatus.REFUND_PENDING, late: true, confirmed: 0, lateCount: 0 };
    }

    const auctionId = pending[0].auctionId;

    const auction = await tx.auction.findUnique({ where: { id: auctionId } });
    const inTime =
      auction !== null &&
      paidAt <= auction.closesAt &&
      (auction.status === 'OPEN' || auction.status === 'CLOSED');

    if (!inTime) {
      const late = await tx.bid.updateMany({
        where: { paymentId: payment.id, status: 'PENDING_PAYMENT' },
        data: { status: 'LATE' },
      });
      return {
        status: PaymentStatus.REFUND_PENDING,
        late: true,
        confirmed: 0,
        lateCount: late.count,
      };
    }

    const confirmed = await tx.bid.updateMany({
      where: { paymentId: payment.id, status: 'PENDING_PAYMENT' },
      data: { status: 'CONFIRMED', confirmedAt: paidAt },
    });

    if (confirmed.count > 0) {
      await this.bumpCounters(tx, auctionId, payment.userId, pending, 1);
    }

    return {
      status: PaymentStatus.PAID,
      late: false,
      confirmed: confirmed.count,
      lateCount: 0,
    };
  }

  /**
   * Hand the live counters (B8) the bids that have just started or stopped counting.
   * They are written here, inside the confirming transaction, because that is the only
   * place they can be kept exactly in step with the bids themselves.
   */
  async bumpCounters(
    tx: Tx,
    auctionId: string,
    userId: string,
    bids: Bid[],
    sign: 1 | -1,
  ): Promise<void> {
    await this.counters.apply(tx, auctionId, userId, bids, sign);
  }

  // --- after the commit -----------------------------------------------------

  private async afterCommit(outcome: ApplyOutcome, source: PaymentEventSource): Promise<void> {
    if (!outcome.changed) return;

    const payment = await this.prisma.payment.findUnique({
      where: { id: outcome.paymentId },
      include: { bids: { select: { auctionId: true } } },
    });
    if (!payment) return;

    const payload = {
      paymentId: payment.id,
      userId: payment.userId,
      auctionId: payment.bids[0]?.auctionId ?? null,
      amountSantim: payment.amountSantim,
      bidCount: outcome.bidsConfirmed || outcome.bidsLate,
      reason: outcome.failureReason,
    };

    if (outcome.late) {
      // Keyed by payment, so a second late webhook cannot pay the money back twice.
      await this.jobs.enqueue(
        JobType.PAYMENT_REFUND,
        { paymentId: payment.id, reason: 'PAID_AFTER_CLOSE' },
        { uniqueKey: uniqueKeyFor(JobType.PAYMENT_REFUND, payment.id) },
      );
      this.events.emit(DomainEvent.BIDS_LATE, payload);
    } else if (outcome.bidsConfirmed > 0) {
      this.events.emit(DomainEvent.BIDS_CONFIRMED, payload);
    } else if (outcome.status === PaymentStatus.FAILED) {
      this.events.emit(DomainEvent.PAYMENT_FAILED, payload);
    }

    this.logger.log(
      `Payment ${payment.txRef} settled as ${outcome.status} from ${source}` +
        ` (${outcome.bidsConfirmed} confirmed, ${outcome.bidsLate} late)`,
    );
  }

  /** Every callback and verify answer is kept, so a disputed payment has a history. */
  async recordEvent(
    paymentId: string,
    source: PaymentEventSource,
    payload: unknown,
    client: PrismaService | Tx = this.prisma,
  ): Promise<void> {
    await client.paymentEvent.create({
      data: {
        paymentId,
        source,
        payload: JSON.parse(JSON.stringify(payload ?? {})) as Prisma.InputJsonValue,
      },
    });
  }
}

export function isSettled(status: PaymentStatus): boolean {
  return SETTLED_PAYMENT_STATUSES.includes(status);
}

/**
 * `SELECT … FOR UPDATE` on the one row, then read it through Prisma: the lock is held
 * by the transaction, and Prisma's own reader maps the columns and timestamps.
 */
async function lockPayment(tx: Tx, paymentId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId}::uuid FOR UPDATE`;
}
