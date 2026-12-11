import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@qedami/shared';
import type { Page } from '../../common/pagination';
import { CursorPageQuery } from '../../common/pagination';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { PaymentsService } from './payments.service';
import { AdminPaymentsQuery, RecordRefundDto } from './dto';
import type { AdminPaymentDetail, AdminPaymentView } from './payment.view';

/**
 * The money, seen from the support desk. Reading a payment and asking the provider
 * again are `SUPPORT` work — that is most of what a support call is — while deciding
 * that a refund has been paid is `ADMIN` work, because it is the one action here that
 * settles money.
 */
@ApiTags('admin: payments')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.SUPPORT, Role.ADMIN)
@Controller('admin/payments')
export class AdminPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get()
  @ApiOperation({ summary: 'Payments, newest first, by status and provider' })
  list(@Query() query: AdminPaymentsQuery): Promise<Page<AdminPaymentView>> {
    return this.payments.adminList(
      { status: query.status, provider: query.provider },
      query.cursor,
      query.limit,
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'One payment with every callback and verify answer' })
  find(@Param('id', ParseUUIDPipe) id: string): Promise<AdminPaymentDetail> {
    return this.payments.adminFind(id);
  }

  @Post(':id/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Ask the provider again what happened to this payment' })
  verify(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
  ): Promise<AdminPaymentDetail> {
    return this.payments.verifyNow(id, actorId);
  }

  @Post(':id/refunded')
  @HttpCode(200)
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Record a refund paid by hand; the payment becomes REFUNDED' })
  recordRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordRefundDto,
    @CurrentUser('id') actorId: string,
  ): Promise<AdminPaymentDetail> {
    return this.payments.recordManualRefund(id, dto, actorId);
  }
}

/** The refunds queue has its own path, as the specification lays it out. */
@ApiTags('admin: payments')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/refunds')
export class AdminRefundsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get()
  @ApiOperation({ summary: 'Every payment waiting for a refund to be paid by hand' })
  list(@Query() query: CursorPageQuery): Promise<Page<AdminPaymentView>> {
    return this.payments.refundQueue(query.cursor, query.limit);
  }
}
