import { IsString, MaxLength, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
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
}
