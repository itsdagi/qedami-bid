import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Page } from '../../common/pagination';
import { Public } from '../auth/decorators/public.decorator';
import { LIST_CACHE_SECONDS, PublicAuctionsService } from './public-auctions.service';
import type { AuctionDetail, AuctionListItem } from './auction.view';
import { ListAuctionsQuery } from './dto';

/** The shop. No login needed, and nothing here reveals another bidder's amounts. */
@ApiTags('auctions')
@Controller('auctions')
export class AuctionsController {
  constructor(private readonly auctions: PublicAuctionsService) {}

  @Public()
  @Get()
  @Header('Cache-Control', `public, max-age=${LIST_CACHE_SECONDS}`)
  @ApiOperation({ summary: 'Live, upcoming or ended auctions' })
  list(@Query() query: ListAuctionsQuery): Promise<Page<AuctionListItem>> {
    return this.auctions.list(query);
  }

  @Public()
  @Get(':slug')
  // Not cached: the detail page carries `serverTime` for the countdown.
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'One auction by slug, in both languages' })
  find(@Param('slug') slug: string): Promise<AuctionDetail> {
    return this.auctions.findBySlug(slug);
  }
}
