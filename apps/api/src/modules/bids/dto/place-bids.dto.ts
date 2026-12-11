import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsEnum, IsInt, IsOptional, Min } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod } from '@qedami/shared';
import { MAX_AMOUNTS_PER_REQUEST } from '../bid-amounts';

export class PlaceBidsDto {
  @ApiProperty({
    description: 'The amounts to bid, in santim. One entry fee is charged for each.',
    example: [137, 250, 1005],
    minItems: 1,
    maxItems: MAX_AMOUNTS_PER_REQUEST,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_AMOUNTS_PER_REQUEST)
  // Money is always an integer number of santim; 1.37 is not an amount.
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Type(() => Number)
  amountsSantim!: number[];

  @ApiPropertyOptional({ enum: Object.values(PaymentMethod) })
  @IsOptional()
  @IsEnum(PaymentMethod)
  method?: PaymentMethod;
}
