import { IsBooleanString, IsEnum, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { CursorPageQuery } from '../../../common/pagination';

/** Which shelf of the shop the reader is looking at. */
export const AuctionTab = {
  live: 'live',
  upcoming: 'upcoming',
  ended: 'ended',
} as const;
export type AuctionTab = (typeof AuctionTab)[keyof typeof AuctionTab];

export class ListAuctionsQuery extends CursorPageQuery {
  @ApiPropertyOptional({ enum: Object.values(AuctionTab), default: AuctionTab.live })
  @IsOptional()
  @IsEnum(AuctionTab)
  tab?: AuctionTab;

  @ApiPropertyOptional({ description: 'Only auctions on the front page' })
  @IsOptional()
  @IsBooleanString()
  featured?: string;
}
