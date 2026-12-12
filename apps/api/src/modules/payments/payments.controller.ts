import {
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  type RawBodyRequest,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ErrorCode } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { SkipCsrf } from '../auth/decorators/skip-csrf.decorator';
import { RateLimit, RateLimitGroup } from '../security';
import { PaymentsService } from './payments.service';
import { PaymentProviderError, WebhookSignatureError } from './providers/payment-provider';
import type { PaymentView } from './payment.view';

@ApiTags('payments')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /**
   * A provider callback. It proves itself with a signature instead of a session, so it
   * is `@Public()` and skips CSRF; the raw bytes are what the signature covers.
   *
   * Always answers quickly, and answers 200 even for a payment already settled, so the
   * provider stops retrying.
   */
  @Public()
  @SkipCsrf()
  @Post('webhooks/:provider')
  @RateLimit(RateLimitGroup.WEBHOOK)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Provider callback; triggers a verify' })
  async webhook(
    @Param('provider') provider: string,
    @Req() request: RawBodyRequest<Request>,
  ): Promise<{ received: true; known: boolean; status?: string }> {
    const rawBody = request.rawBody ?? Buffer.from('');

    try {
      return await this.payments.handleWebhook(provider, headersOf(request), rawBody);
    } catch (error) {
      if (error instanceof WebhookSignatureError) {
        // 401, and nothing is written: an unsigned callback is not evidence of anything.
        throw new ApiError(ErrorCode.UNAUTHENTICATED, error.message);
      }
      if (error instanceof PaymentProviderError) {
        // Let the provider retry; reconciliation would catch it within five minutes anyway.
        throw new ApiError(
          ErrorCode.PAYMENT_PROVIDER_ERROR,
          'Could not verify the payment with the provider',
        );
      }
      throw error;
    }
  }

  /** Where the wallet sends the bidder back. Redirects into the web app. */
  @Public()
  @Get('return/:provider')
  @ApiOperation({ summary: 'Provider return URL; verifies then redirects' })
  async return(
    @Param('provider') provider: string,
    @Res() response: Response,
    @Query('tx_ref') txRef?: string,
  ): Promise<void> {
    const target = await this.payments.handleReturn(provider, txRef);
    response.setHeader('Cache-Control', 'no-store');
    response.redirect(302, target);
  }

  /**
   * The bidder gave up on a checkout (B6). Verifies first, so somebody who paid and
   * then pressed cancel keeps their bids.
   */
  @Post(':id/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Give up on one of your own unpaid checkouts' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
  ): Promise<PaymentView> {
    return this.payments.cancelIfUnpaid(id, userId);
  }

  /**
   * Polled every couple of seconds while a checkout is open. Declared last: a literal
   * path like `return/chapa` must be matched before this catch-all parameter.
   */
  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'One of your own payments and its bids' })
  find(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
  ): Promise<PaymentView> {
    return this.payments.findForOwner(id, userId);
  }
}

/** Express lower-cases header names; a repeated header arrives as an array. */
function headersOf(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? (value[0] ?? '') : value;
  }
  return headers;
}
