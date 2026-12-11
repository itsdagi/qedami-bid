import { Type } from 'class-transformer';
import { IsIn, IsString, Length, ValidateIf } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { EXCLUSION_MONTHS, type ExclusionMonths } from '../exclusions.service';

export class SelfExcludeDto {
  @ApiProperty({
    enum: EXCLUSION_MONTHS,
    nullable: true,
    description: 'Six months, twelve, or null for no end date',
  })
  @ValidateIf((_object, value) => value !== null)
  @Type(() => Number)
  @IsIn([...EXCLUSION_MONTHS])
  months!: ExclusionMonths | null;

  /** Asked for because this cannot be undone. */
  @ApiProperty({ minLength: 1, maxLength: 200 })
  @IsString()
  @Length(1, 200)
  password!: string;
}
