import { IsEnum, IsOptional, IsString, Length } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { Language } from '@qedami/shared';

/**
 * The only two fields a user may edit about themselves. Phone changes go through
 * `/me/phone/start` with a code, and the date of birth is fixed once the account
 * exists — the global `forbidNonWhitelisted` pipe rejects either here.
 */
export class UpdateProfileDto {
  @ApiPropertyOptional({ example: 'Kebede Alemu', minLength: 2, maxLength: 80 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 80)
  fullName?: string;

  @ApiPropertyOptional({ enum: Object.values(Language) })
  @IsOptional()
  @IsEnum(Language)
  language?: Language;
}
