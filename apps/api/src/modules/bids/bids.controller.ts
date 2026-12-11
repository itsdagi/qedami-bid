import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiError } from '../../common/errors/api-error';
import type { Page } from '../../common/pagination';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { VerifiedPhoneGuard } from '../auth/guards/verified-phone.guard';
import type { CheckoutView } from '../payments/payment.view';
import { BidsService } from './bids.service';
import { MyBidsQuery, PlaceBidsDto } from './dto';
import type { MyBidView, MyBidsGroup } from './bid.view';

/** Longest `Idempotency-Key` we will look at. A UUID is 36 characters. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

@ApiTags('bids')
@Controller('auctions')
export class BidsController {
  constructor(private readonly bids: BidsService) {}

  /**
   * Pick amounts and pay one entry fee for each. The bids exist as soon as this
   * answers, but they are `PENDING_PAYMENT` and count for nothing until the payment
   * is confirmed (B5).
   */
  @Post(':id/bids')
  @HttpCode(201)
  @UseGuards(VerifiedPhoneGuard)
  @Header('Cache-Control', 'no-store')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Repeat a request safely: the same key returns the first checkout.',
  })
  @ApiOperation({ summary: 'Bid one or more amounts in an open auction' })
  place(
    @Param('id', ParseUUIDPipe) auctionId: string,
    @Body() dto: PlaceBidsDto,
    @CurrentUser('id') userId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<CheckoutView> {
    return this.bids.placeBids({
      userId,
      auctionId,
      dto,
      idempotencyKey: readIdempotencyKey(idempotencyKey),
    });
  }

  /** The caller's own bids in one auction. Never anybody else's amounts. */
  @Get(':id/my-bids')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Your bids in this auction' })
  mine(
    @Param('id', ParseUUIDPipe) auctionId: string,
    @CurrentUser('id') userId: string,
  ): Promise<{ data: MyBidView[] }> {
    return this.bids.myBids(auctionId, userId);
  }
}

/** `GET /me/bids` sits with the rest of `/me`, so it has its own controller. */
@ApiTags('bids')
@Controller('me')
export class MeBidsController {
  constructor(private readonly bids: BidsService) {}

  @Get('bids')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Your bids, grouped by auction' })
  list(
    @CurrentUser('id') userId: string,
    @Query() query: MyBidsQuery,
  ): Promise<Page<MyBidsGroup>> {
    return this.bids.myAuctions(userId, query);
  }
}

function readIdempotencyKey(value?: string): string | undefined {
  const key = value?.trim();
  if (!key) return undefined;

  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw ApiError.validation('Idempotency-Key is too long', {
      fields: [
        {
          field: 'Idempotency-Key',
          constraints: [`must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`],
        },
      ],
    });
  }

  return key;
}
