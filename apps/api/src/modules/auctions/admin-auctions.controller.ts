import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { IsEnum, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { AuctionStatus, Role } from '@qedami/shared';
import type { Page } from '../../common/pagination';
import { CursorPageQuery } from '../../common/pagination';
import { StorageService, type PresignedUpload } from '../../infra/storage.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import type { AuthPrincipal } from '../auth/auth.types';
import { AuctionsService } from './auctions.service';
import type { AdminAuctionView, AdminBidRow } from './auction.view';
import { CancelAuctionDto, CreateAuctionDto, PresignUploadDto, UpdateAuctionDto } from './dto';

class AdminListQuery extends CursorPageQuery {
  @ApiPropertyOptional({ enum: Object.values(AuctionStatus) })
  @IsOptional()
  @IsEnum(AuctionStatus)
  status?: AuctionStatus;
}

/** Staff side of auctions. Admins only — `SUPPORT` may read nothing here. */
@ApiTags('admin: auctions')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/auctions')
export class AdminAuctionsController {
  constructor(private readonly auctions: AuctionsService) {}

  @Get()
  @ApiOperation({ summary: 'Every auction, newest first, drafts included' })
  list(@Query() query: AdminListQuery): Promise<Page<AdminAuctionView>> {
    return this.auctions.adminList(query.status, query.cursor, query.limit);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One auction by id, with storage keys' })
  find(@Param('id', ParseUUIDPipe) id: string): Promise<AdminAuctionView> {
    return this.auctions.adminFind(id);
  }

  @Get(':id/bids')
  @ApiOperation({
    summary: 'The bid list — 403 BIDS_HIDDEN_UNTIL_CLOSE while the auction is taking bids',
  })
  bids(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CursorPageQuery,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<Page<AdminBidRow>> {
    return this.auctions.adminBids(id, actorOf(principal, req), query.cursor, query.limit);
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a draft auction' })
  create(
    @Body() dto: CreateAuctionDto,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<AdminAuctionView> {
    return this.auctions.create(dto, actorOf(principal, req));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Edit an auction, as far as its status allows' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAuctionDto,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<AdminAuctionView> {
    return this.auctions.update(id, dto, actorOf(principal, req));
  }

  @Post(':id/publish')
  @HttpCode(200)
  @ApiOperation({ summary: 'Validate a draft and schedule it' })
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<AdminAuctionView> {
    return this.auctions.publish(id, actorOf(principal, req));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel with a reason; refunds every paid entry fee' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelAuctionDto,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<AdminAuctionView & { refundsQueued: number }> {
    return this.auctions.cancel(id, dto, actorOf(principal, req));
  }
}

/** Image uploads. Separate controller, same role: the path is `/admin/uploads`. */
@ApiTags('admin: uploads')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/uploads')
export class AdminUploadsController {
  constructor(private readonly storage: StorageService) {}

  @Post('presign')
  @HttpCode(200)
  @ApiOperation({ summary: 'A URL to upload one image to, and the key to save on the auction' })
  presign(@Body() dto: PresignUploadDto): Promise<PresignedUpload> {
    return this.storage.presignUpload(dto.contentType, dto.size);
  }
}

function actorOf(principal: AuthPrincipal, req: Request) {
  return { actorId: principal.id, ip: req.ip ?? null };
}
