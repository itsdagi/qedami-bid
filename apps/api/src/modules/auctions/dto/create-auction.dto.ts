import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { FeedbackMode } from '@qedami/shared';

export const MAX_AUCTION_IMAGES = 10;
/** Lower-case letters, digits and single hyphens. */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/**
 * Creating a draft. Nothing here is checked against the publish rules yet — a draft is
 * allowed to be half-finished — but the times and the bid range must already satisfy
 * the database's own CHECK constraints, so they are validated on the way in.
 */
export class CreateAuctionDto {
  @ApiPropertyOptional({
    example: 'samsung-a55',
    description: 'URL name. Built from titleEn when left out.',
  })
  @IsOptional()
  @trimmed()
  @IsString()
  @Length(3, 80)
  @Matches(SLUG_PATTERN, { message: 'slug must be lower-case words separated by hyphens' })
  slug?: string;

  @ApiProperty({ example: 'ሳምሱንግ A55' })
  @trimmed()
  @IsString()
  @Length(1, 160)
  titleAm!: string;

  @ApiProperty({ example: 'Samsung A55' })
  @trimmed()
  @IsString()
  @Length(1, 160)
  titleEn!: string;

  @ApiProperty({ example: 'መግለጫ…' })
  @trimmed()
  @IsString()
  @Length(1, 8000)
  descriptionAm!: string;

  @ApiProperty({ example: 'Description…' })
  @trimmed()
  @IsString()
  @Length(1, 8000)
  descriptionEn!: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Storage keys from /admin/uploads/presign; the first is the cover.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_AUCTION_IMAGES)
  @IsString({ each: true })
  images?: string[];

  @ApiProperty({ example: 2_500_000, description: 'Shop price in santim' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  retailValueSantim!: number;

  @ApiPropertyOptional({ default: 1, description: 'Lowest amount a bidder may choose' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  minBidSantim?: number;

  @ApiProperty({ example: 10_000 })
  @Type(() => Number)
  @IsInt()
  @Min(2)
  maxBidSantim!: number;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  bidStepSantim?: number;

  @ApiProperty({ example: 2_000, description: 'What one bid costs, in santim' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  entryFeeSantim!: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  deliveryFeeSantim?: number;

  @ApiPropertyOptional({ description: 'Null means no limit' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxBidsPerUser?: number;

  @ApiPropertyOptional({ enum: Object.values(FeedbackMode), default: FeedbackMode.OWN_STATUS })
  @IsOptional()
  @IsEnum(FeedbackMode)
  feedbackMode?: FeedbackMode;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  featured?: boolean;

  @ApiProperty({ example: '2027-01-10T09:00:00.000Z' })
  @IsISO8601()
  startsAt!: string;

  @ApiProperty({ example: '2027-01-17T09:00:00.000Z' })
  @IsISO8601()
  closesAt!: string;

  @ApiProperty({ example: '2027-01-17T09:15:00.000Z' })
  @IsISO8601()
  resultsAt!: string;
}
