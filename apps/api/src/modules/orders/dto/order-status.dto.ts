import { Transform } from 'class-transformer';
import { IsEnum, IsOptional, IsString, Length } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** The statuses staff move an order through by hand. */
export const FULFILMENT_STATUSES = ['PREPARING', 'SHIPPED', 'DELIVERED'] as const;
export type FulfilmentStatus = (typeof FULFILMENT_STATUSES)[number];

export class OrderStatusDto {
  @ApiProperty({ enum: FULFILMENT_STATUSES })
  @IsEnum(FULFILMENT_STATUSES)
  status!: FulfilmentStatus;

  @ApiPropertyOptional({ description: 'Courier, waybill or handover note', maxLength: 500 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(0, 500)
  trackingNote?: string;
}
