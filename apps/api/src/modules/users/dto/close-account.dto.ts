import { IsString, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CloseAccountDto {
  /** Closing is irreversible for the user, so it is confirmed with the password. */
  @ApiProperty({ description: 'The account password' })
  @IsString()
  @MinLength(1, { message: 'password is required' })
  password!: string;
}
