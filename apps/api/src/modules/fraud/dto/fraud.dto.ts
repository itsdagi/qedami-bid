import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { FraudOutcome, FraudSeverity, FraudSignal } from '@qedami/shared';

const SIGNALS = Object.values(FraudSignal);
const SEVERITIES = Object.values(FraudSeverity);
const OUTCOMES = Object.values(FraudOutcome);

export class FraudFlagsQuery {
  @ApiPropertyOptional({ enum: SIGNALS })
  @IsOptional()
  @IsIn(SIGNALS)
  signal?: FraudSignal;

  @ApiPropertyOptional({ enum: SEVERITIES })
  @IsOptional()
  @IsIn(SEVERITIES)
  severity?: FraudSeverity;

  @ApiPropertyOptional({
    enum: ['open', 'reviewed'],
    description: 'open = nobody has reviewed it yet. Omit for both.',
  })
  @IsOptional()
  @IsIn(['open', 'reviewed'])
  state?: 'open' | 'reviewed';

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  userId?: string;

  @ApiPropertyOptional({ description: 'Id of the last flag on the previous page.' })
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ReviewFraudFlagDto {
  @ApiPropertyOptional({ enum: OUTCOMES })
  @IsIn(OUTCOMES)
  outcome!: FraudOutcome;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
