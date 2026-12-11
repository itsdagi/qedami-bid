import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PhoneField } from './phone.transform';
import { MAX_PASSWORD_LENGTH } from '../password.service';

export class LoginDto {
  @PhoneField()
  phone!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_PASSWORD_LENGTH)
  password!: string;

  /**
   * Staff only, and only on the second call: the first login with the right password
   * sends a code and answers 401 `STAFF_OTP_REQUIRED`. A normal account that sends one
   * is ignored rather than refused — it costs nothing and keeps one login form for all.
   */
  @ApiPropertyOptional({ example: '123456', description: 'The six-digit staff login code' })
  @IsOptional()
  @Matches(/^\d{6}$/, { message: 'code must be six digits' })
  code?: string;
}
