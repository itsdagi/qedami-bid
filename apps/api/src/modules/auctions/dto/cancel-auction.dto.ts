import { IsString, Length } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

export class CancelAuctionDto {
  /** Shown to bidders and kept on the auction, so it has to say something. */
  @ApiProperty({ example: 'The supplier could not deliver the item' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(10, 500)
  reason!: string;
}
