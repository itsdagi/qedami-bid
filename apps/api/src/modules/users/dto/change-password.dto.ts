import { IsString, Length, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../../auth/password.service';

export class ChangePasswordDto {
  /** Not length-checked against the current rules: an old password may predate them. */
  @ApiProperty({ description: 'The password the user signs in with today' })
  @IsString()
  @MinLength(1, { message: 'currentPassword is required' })
  currentPassword!: string;

  @ApiProperty({ minLength: MIN_PASSWORD_LENGTH, maxLength: MAX_PASSWORD_LENGTH })
  @IsString()
  @Length(MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH)
  newPassword!: string;
}
