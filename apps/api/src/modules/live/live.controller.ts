import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Role } from '@qedami/shared';
import { sendWithEtag } from '../../common/etag';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { LiveCountersService, type LiveCounters } from './live-counters.service';
import { LiveService } from './live.service';

/** How long a shared cache may keep the live counters. */
export const LIVE_CACHE_SECONDS = 5;

@ApiTags('live')
@Controller('auctions')
export class LiveController {
  constructor(private readonly live: LiveService) {}

  /**
   * Polled every ten seconds by anybody watching an auction. Answers `304` until a bid
   * is confirmed or the auction's status changes, which is what makes that affordable.
   */
  @Public()
  @Get(':id/live')
  @ApiOperation({ summary: 'Live counters and the effective status' })
  async auction(
    @Param('id', ParseUUIDPipe) auctionId: string,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const { payload, etag } = await this.live.auctionLive(auctionId);
    sendWithEtag(request, response, etag, payload, `public, max-age=${LIVE_CACHE_SECONDS}`);
  }
}

/** `GET /me/summary` sits with the rest of `/me`. */
@ApiTags('live')
@Controller('me')
export class MeSummaryController {
  constructor(private readonly live: LiveService) {}

  @Get('summary')
  @ApiOperation({ summary: 'Badge counts for the signed-in header' })
  async summary(
    @CurrentUser('id') userId: string,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const { payload, etag } = await this.live.summary(userId);
    sendWithEtag(request, response, etag, payload, 'private, max-age=0, must-revalidate');
  }
}

/** The admin button behind "are the counters still right?". */
@ApiTags('admin')
@Roles(Role.ADMIN)
@Controller('admin/auctions')
export class AdminCountersController {
  constructor(private readonly counters: LiveCountersService) {}

  @Post(':id/counters/rebuild')
  // A rebuild creates nothing; it repairs what is already there.
  @HttpCode(200)
  @ApiOperation({ summary: 'Recompute an auction’s live counters from its bids' })
  rebuild(@Param('id', ParseUUIDPipe) auctionId: string): Promise<LiveCounters> {
    return this.counters.rebuild(auctionId);
  }
}
