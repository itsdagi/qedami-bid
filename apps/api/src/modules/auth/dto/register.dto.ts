import { Equals, IsEnum, IsOptional, IsString, Length, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Language } from '@qedami/shared';
import { PhoneField } from './phone.transform';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../password.service';

export class RegisterDto {
  @PhoneField()
  phone!: string;

  @ApiProperty({ example: '123456', description: 'The six-digit code sent by SMS' })
  @Matches(/^\d{6}$/, { message: 'code must be six digits' })
  code!: string;

  @ApiProperty({ example: 'Kebede Alemu' })
  @IsString()
  @Length(2, 80)
  fullName!: string;

  @ApiProperty({ minLength: MIN_PASSWORD_LENGTH, maxLength: MAX_PASSWORD_LENGTH })
  @IsString()
  @Length(MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH)
  password!: string;

  @ApiProperty({ example: '1995-06-20', description: 'Date of birth, YYYY-MM-DD' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'dateOfBirth must be YYYY-MM-DD' })
  dateOfBirth!: string;

  @ApiPropertyOptional({ enum: Object.values(Language), default: Language.am })
  @IsOptional()
  @IsEnum(Language)
  language?: Language;

  @ApiProperty({ example: true })
  @Equals(true, { message: 'You must accept the terms' })
  acceptTerms!: boolean;

  @ApiProperty({ example: true })
  @Equals(true, { message: 'You must confirm you are 18 or older' })
  confirmAdult!: boolean;
}
