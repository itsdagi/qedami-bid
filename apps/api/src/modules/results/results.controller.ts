import {
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Role } from '@qedami/shared';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PublicResultsService } from './public-results.service';
import { ResultsService, type DryRun, type ResultRun } from './results.service';
import { ResultPageQuery } from './dto';
import type { PublicResultView } from './results.view';

/** The published result. Public, because a result nobody can check is worth nothing. */
@ApiTags('results')
@Controller('auctions')
export class ResultsController {
  constructor(private readonly results: PublicResultsService) {}

  @Public()
  @Get(':id/results')
  // A published result never changes, so it can be cached hard.
  @Header('Cache-Control', 'public, max-age=60')
  @ApiOperation({ summary: 'The winner, the totals and the amount distribution' })
  find(
    @Param('id', ParseUUIDPipe) auctionId: string,
    @Query() query: ResultPageQuery,
  ): Promise<PublicResultView> {
    return this.results.find(auctionId, { cursor: query.cursor, limit: query.limit });
  }

  /** Every confirmed bid as `bidId,amountSantim`, so anyone can recompute the hash. */
  @Public()
  @Get(':id/results/bids.csv')
  @ApiOperation({ summary: 'The confirmed bid set this result was computed from' })
  async csv(
    @Param('id', ParseUUIDPipe) auctionId: string,
    @Res() response: Response,
  ): Promise<void> {
    const body = await this.results.bidsCsvFor(auctionId);

    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader('Cache-Control', 'public, max-age=60');
    response.setHeader('Content-Disposition', `attachment; filename="bids-${auctionId}.csv"`);
    response.send(body);
  }
}

/** Staff tools: try the computation out, or settle an auction the provider stranded. */
@ApiTags('admin')
@Roles(Role.ADMIN)
@Controller('admin/auctions')
export class AdminResultsController {
  constructor(private readonly results: ResultsService) {}

  @Post(':id/results/dry-run')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Compute a closed auction’s result without saving it' })
  dryRun(@Param('id', ParseUUIDPipe) auctionId: string): Promise<DryRun> {
    return this.results.dryRun(auctionId);
  }

  @Post(':id/results/force')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Publish a result now, treating unresolved payments as late',
  })
  force(
    @Param('id', ParseUUIDPipe) auctionId: string,
    @CurrentUser('id') actorId: string,
  ): Promise<ResultRun> {
    return this.results.settleAuction(auctionId, { force: true, actorId });
  }
}
