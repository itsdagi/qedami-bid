import { Type } from 'class-transformer';
import { IsInt, IsOptional, Min, ValidateIf } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** The smallest cap worth setting. Zero would mean "never bid", which is a break. */
export const MIN_LIMIT_SANTIM = 100;

/**
 * `null` removes a limit; leaving a field out changes nothing. The difference matters,
 * so the pipe must not turn one into the other: `@ValidateIf` lets `null` through and
 * `undefined` is simply absent.
 */
export class SetLimitsDto {
  @ApiPropertyOptional({ nullable: true, minimum: MIN_LIMIT_SANTIM, example: 30_000 })
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @Type(() => Number)
  @IsInt()
  @Min(MIN_LIMIT_SANTIM)
  daily?: number | null;

  @ApiPropertyOptional({ nullable: true, minimum: MIN_LIMIT_SANTIM })
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @Type(() => Number)
  @IsInt()
  @Min(MIN_LIMIT_SANTIM)
  weekly?: number | null;

  @ApiPropertyOptional({ nullable: true, minimum: MIN_LIMIT_SANTIM })
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @Type(() => Number)
  @IsInt()
  @Min(MIN_LIMIT_SANTIM)
  monthly?: number | null;
}
