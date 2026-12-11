import { Type } from 'class-transformer';
import { IsInt, IsNumberString, IsOptional, Max, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { DISTRIBUTION_PAGE_SIZE } from '../results.view';

/** Paging for the amount distribution: the cursor is the last amount already seen. */
export class ResultPageQuery {
  @ApiPropertyOptional({ description: 'The last amountSantim on the previous page' })
  @IsOptional()
  @IsNumberString()
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: DISTRIBUTION_PAGE_SIZE, default: DISTRIBUTION_PAGE_SIZE })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(DISTRIBUTION_PAGE_SIZE)
  limit?: number;
}
