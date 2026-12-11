import { Controller, Get, Header, Param, Post, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { formatEtb } from '@qedami/shared';
import { Clock } from '../../common/clock';
import { ApiError } from '../../common/errors/api-error';
import { PrismaService } from '../../infra/prisma.service';
import { Public } from '../auth/decorators/public.decorator';
import { SkipCsrf } from '../auth/decorators/skip-csrf.decorator';
import { PaymentEventSource, PaymentVerificationService } from './payment-verification.service';
import { PaymentsService } from './payments.service';
import { MockProvider } from './providers/mock.provider';

/**
 * The fake wallet. `MockProvider.createCheckout` points a browser here, and the two
 * buttons do exactly what a real provider's callback would: record an outcome, then let
 * `verify` decide what it means.
 *
 * Registered only when `NODE_ENV` is not production, so the route does not exist on the
 * live site — see `mockPayControllers`.
 */
@ApiExcludeController()
@Public()
@SkipCsrf()
@Controller('mock-pay')
export class MockPayController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly verification: PaymentVerificationService,
    private readonly mock: MockProvider,
    private readonly clock: Clock,
  ) {}

  @Get(':txRef')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async page(@Param('txRef') txRef: string): Promise<string> {
    const payment = await this.payments.findByTxRef(txRef);
    if (!payment) throw ApiError.notFound('Payment');
    return renderPage(txRef, payment.amountSantim, payment.status);
  }

  @Post(':txRef/pay')
  async pay(@Param('txRef') txRef: string, @Res() response: Response): Promise<void> {
    const payment = await this.payments.findByTxRef(txRef);
    if (!payment) throw ApiError.notFound('Payment');

    this.mock.markPaid(txRef, {
      amountSantim: payment.amountSantim,
      paidAt: this.clock.now(),
      payerPhone: (await this.phoneOf(payment.userId)) ?? undefined,
    });

    await this.verification.verifyAndApply(payment, PaymentEventSource.WEBHOOK);
    response.redirect(302, await this.payments.handleReturn('mock', txRef));
  }

  @Post(':txRef/fail')
  async fail(@Param('txRef') txRef: string, @Res() response: Response): Promise<void> {
    const payment = await this.payments.findByTxRef(txRef);
    if (!payment) throw ApiError.notFound('Payment');

    this.mock.markFailed(txRef);
    await this.verification.verifyAndApply(payment, PaymentEventSource.WEBHOOK);
    response.redirect(302, await this.payments.handleReturn('mock', txRef));
  }

  private async phoneOf(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { phone: true },
    });
    return user?.phone ?? null;
  }
}

/**
 * The mock wallet's controllers, or none at all in production. A pure function so the
 * promise "this route does not exist on the live site" is itself testable.
 */
export function mockPayControllers(nodeEnv: string | undefined): (typeof MockPayController)[] {
  return nodeEnv === 'production' ? [] : [MockPayController];
}

function renderPage(txRef: string, amountSantim: number, status: string): string {
  const safeRef = escapeHtml(txRef);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mock wallet — Qedami Bid</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; background: #0f172a; color: #f8fafc; }
  .card { max-width: 24rem; margin: 10vh auto; background: #1e293b; border-radius: 0.75rem; padding: 1.5rem; }
  h1 { font-size: 1.1rem; margin: 0 0 1rem; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 0.35rem 0.75rem; font-size: 0.9rem; margin: 0 0 1.5rem; }
  dt { color: #94a3b8; }
  dd { margin: 0; font-variant-numeric: tabular-nums; }
  form { display: inline; }
  button { font: inherit; padding: 0.6rem 1.2rem; border: 0; border-radius: 0.5rem; cursor: pointer; }
  .pay { background: #22c55e; color: #052e16; margin-right: 0.5rem; }
  .fail { background: #ef4444; color: #450a0a; }
  p { color: #94a3b8; font-size: 0.8rem; margin: 1.5rem 0 0; }
</style>
</head>
<body>
  <div class="card">
    <h1>Mock wallet</h1>
    <dl>
      <dt>Reference</dt><dd>${safeRef}</dd>
      <dt>Amount</dt><dd>ETB ${formatEtb(amountSantim)}</dd>
      <dt>Status</dt><dd>${escapeHtml(status)}</dd>
    </dl>
    <form method="post" action="${safeRef}/pay"><button class="pay" type="submit">Pay</button></form>
    <form method="post" action="${safeRef}/fail"><button class="fail" type="submit">Fail</button></form>
    <p>Development only. This page stands in for Telebirr or CBE Birr and never moves real money.</p>
  </div>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ??
      character,
  );
}
