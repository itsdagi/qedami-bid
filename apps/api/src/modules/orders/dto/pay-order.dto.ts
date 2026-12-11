import { IsEnum, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod } from '@qedami/shared';

export class PayOrderDto {
  @ApiPropertyOptional({ enum: Object.values(PaymentMethod) })
  @IsOptional()
  @IsEnum(PaymentMethod)
  method?: PaymentMethod;
}
