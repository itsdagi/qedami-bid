import { IsString, Matches, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { PhoneField } from '../../auth/dto/phone.transform';

export class ConfirmPhoneChangeDto {
  @PhoneField()
  newPhone!: string;

  @ApiProperty({ example: '123456', description: 'The six-digit code sent to the new number' })
  @Matches(/^\d{6}$/, { message: 'code must be six digits' })
  code!: string;

  /** Asked for again so a stolen session cannot move the account to another phone. */
  @ApiProperty({ description: 'The account password' })
  @IsString()
  @MinLength(1, { message: 'password is required' })
  password!: string;
}
