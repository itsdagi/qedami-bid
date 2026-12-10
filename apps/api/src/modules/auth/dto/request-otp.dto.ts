import { IsEnum, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Language } from '@qedami/shared';
import { PhoneField } from './phone.transform';

/**
 * Purposes a visitor may ask for without signing in. Staff 2FA (LOGIN) arrives in B12;
 * CHANGE_PHONE is issued by `POST /me/phone/start`, which needs a session.
 */
export const PublicOtpPurpose = {
  REGISTER: 'REGISTER',
  RESET_PASSWORD: 'RESET_PASSWORD',
} as const;
export type PublicOtpPurpose = (typeof PublicOtpPurpose)[keyof typeof PublicOtpPurpose];

export class RequestOtpDto {
  @PhoneField()
  phone!: string;

  @ApiProperty({ enum: Object.values(PublicOtpPurpose), example: PublicOtpPurpose.REGISTER })
  @IsEnum(PublicOtpPurpose)
  purpose!: PublicOtpPurpose;

  @ApiPropertyOptional({ enum: Object.values(Language), default: Language.am })
  @IsOptional()
  @IsEnum(Language)
  language?: Language;
}
