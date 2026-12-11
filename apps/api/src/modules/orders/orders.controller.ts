import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { OrderStatus, Role } from '@qedami/shared';
import { IsEnum, IsOptional } from 'class-validator';
import { CursorPageQuery, type Page } from '../../common/pagination';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { OrdersService } from './orders.service';
import { DeliveryDto, MarkOrderPaidDto, OrderStatusDto, PayOrderDto } from './dto';
import type { OrderView } from './order.view';

/** `GET /me/orders` sits with the rest of `/me`. */
@ApiTags('orders')
@Controller('me')
export class MeOrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get('orders')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'The prizes you have won' })
  list(
    @CurrentUser('id') userId: string,
    @Query() query: CursorPageQuery,
  ): Promise<Page<OrderView>> {
    return this.orders.listForUser(userId, query.cursor, query.limit);
  }
}

@ApiTags('orders')
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'One order: the prize, the sum and the deadline' })
  find(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: Role,
  ): Promise<OrderView> {
    return this.orders.findFor(id, userId, role);
  }

  @Put(':id/delivery')
  @ApiOperation({ summary: 'Say where the prize should go' })
  setDelivery(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeliveryDto,
    @CurrentUser('id') userId: string,
  ): Promise<OrderView> {
    return this.orders.setDelivery(id, userId, dto);
  }

  /** The winning amount plus delivery, in one checkout. Needs an address first. */
  @Post(':id/pay')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Pay for the prize you won' })
  pay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PayOrderDto,
    @CurrentUser('id') userId: string,
  ): Promise<{ paymentId: string; checkoutUrl: string; expiresAt: string }> {
    return this.orders.pay(id, userId, dto);
  }
}

class AdminOrdersQuery extends CursorPageQuery {
  @ApiPropertyOptional({ enum: Object.values(OrderStatus) })
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;
}

/**
 * Fulfilment and the orders queue. B9 built the status move, because delivering an
 * order is what completes an auction; B12 added the list and the manual payment.
 */
@ApiTags('admin: orders')
@Roles(Role.ADMIN)
@Controller('admin/orders')
export class AdminOrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Winner orders, newest first, by status' })
  list(@Query() query: AdminOrdersQuery): Promise<Page<OrderView>> {
    return this.orders.adminList(query.status, query.cursor, query.limit);
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Move an order through preparing, shipped and delivered' })
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OrderStatusDto,
    @CurrentUser('id') actorId: string,
  ): Promise<OrderView> {
    return this.orders.setStatus(id, dto, actorId);
  }

  @Post(':id/mark-paid')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Record a payment taken outside the providers, with its reference' })
  markPaid(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkOrderPaidDto,
    @CurrentUser('id') actorId: string,
  ): Promise<OrderView> {
    return this.orders.markPaid(id, dto, actorId);
  }
}
