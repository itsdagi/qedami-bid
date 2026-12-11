import { IsEnum, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { CursorPageQuery } from '../../../common/pagination';

/** Which of their auctions a bidder is looking at. */
export const BidsTab = { active: 'active', past: 'past' } as const;
export type BidsTab = (typeof BidsTab)[keyof typeof BidsTab];

export class MyBidsQuery extends CursorPageQuery {
  @ApiPropertyOptional({ enum: Object.values(BidsTab), default: BidsTab.active })
  @IsOptional()
  @IsEnum(BidsTab)
  tab?: BidsTab;
}
