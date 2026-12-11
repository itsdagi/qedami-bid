import { Transform } from 'class-transformer';
import { IsOptional, IsString, Length } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PhoneField } from '../../auth/dto/phone.transform';

const trim = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Where the prize is going, and who will take delivery of it. */
export class DeliveryDto {
  @ApiProperty({ example: 'Kebede Alemu', minLength: 2, maxLength: 120 })
  @trim()
  @IsString()
  @Length(2, 120)
  recipientName!: string;

  /** Not always the account's own number: somebody else may receive the prize. */
  @PhoneField()
  recipientPhone!: string;

  @ApiProperty({ example: 'Addis Ababa', minLength: 2, maxLength: 80 })
  @trim()
  @IsString()
  @Length(2, 80)
  city!: string;

  @ApiProperty({ example: 'Bole', minLength: 2, maxLength: 80 })
  @trim()
  @IsString()
  @Length(2, 80)
  subCity!: string;

  @ApiProperty({ example: 'Woreda 03, house 142, near Ramada Hotel', maxLength: 300 })
  @trim()
  @IsString()
  @Length(5, 300)
  addressLine!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @trim()
  @IsString()
  @Length(0, 500)
  deliveryNote?: string;
}
