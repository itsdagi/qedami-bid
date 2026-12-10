import { IsInt, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import { ALLOWED_IMAGE_TYPES, MAX_IMAGE_BYTES } from '../../../infra/storage.service';

export class PresignUploadDto {
  @ApiProperty({ enum: ALLOWED_IMAGE_TYPES, example: 'image/jpeg' })
  @IsString()
  contentType!: string;

  @ApiProperty({ maximum: MAX_IMAGE_BYTES, description: 'Size in bytes' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_IMAGE_BYTES)
  size!: number;
}
