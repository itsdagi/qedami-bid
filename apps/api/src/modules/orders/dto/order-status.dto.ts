import { Transform } from 'class-transformer';
import { IsBoolean, IsEnum, IsOptional, IsString, Length } from 'class-validator';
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

  /**
   * Set on `DELIVERED` when staff checked the winner's ID against the name and number
   * on the account. B9 asks for the fact to be recorded and nothing more — never the
   * ID number itself — so it lands in the audit entry and in no column.
   */
  @ApiPropertyOptional({ description: 'The handover identity check was done' })
  @IsOptional()
  @IsBoolean()
  identityChecked?: boolean;
}

/** Marking an order paid outside the payment providers: cash, bank transfer, a kiosk. */
export class MarkOrderPaidDto {
  @ApiProperty({ description: 'The receipt, transfer or deposit reference' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(3, 100)
  reference!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(0, 500)
  note?: string;
}
