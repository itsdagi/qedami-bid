import { Type } from 'class-transformer';
import { IsIn } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { BREAK_DAYS, type BreakDays } from '../exclusions.service';

export class StartBreakDto {
  @ApiProperty({ enum: BREAK_DAYS, description: 'How many days to stop bidding for' })
  @Type(() => Number)
  @IsIn([...BREAK_DAYS])
  days!: BreakDays;
}
