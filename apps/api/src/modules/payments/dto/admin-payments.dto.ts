import { IsEnum, IsOptional, IsString, Length } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { PaymentStatus, Provider } from '@qedami/shared';
import { CursorPageQuery } from '../../../common/pagination';

export class AdminPaymentsQuery extends CursorPageQuery {
  @ApiPropertyOptional({ enum: Object.values(PaymentStatus) })
  @IsOptional()
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;

  @ApiPropertyOptional({ enum: Object.values(Provider) })
  @IsOptional()
  @IsEnum(Provider)
  provider?: Provider;
}

/** Recording a refund somebody made by hand, at a bank counter or in a wallet app. */
export class RecordRefundDto {
  @ApiProperty({ description: "The bank or wallet's own reference for the transfer" })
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
