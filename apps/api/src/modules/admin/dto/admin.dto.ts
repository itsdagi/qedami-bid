import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsISO8601,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Language, Role, UserStatus } from '@qedami/shared';
import { CursorPageQuery } from '../../../common/pagination';
import { PhoneField } from '../../auth/dto/phone.transform';
import { MAX_PASSWORD_LENGTH } from '../../auth/password.service';

/** Statuses an admin may set. `CLOSED` is the account holder's own decision (B3). */
export const SETTABLE_USER_STATUSES = [UserStatus.ACTIVE, UserStatus.SUSPENDED] as const;
export type SettableUserStatus = (typeof SETTABLE_USER_STATUSES)[number];

export class MetricsQuery {
  @ApiPropertyOptional({
    description: 'Start, inclusive. A bare YYYY-MM-DD means midnight in Addis Ababa.',
    example: '2026-12-01',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({
    description: 'End. A bare YYYY-MM-DD includes the whole of that day in Addis Ababa.',
    example: '2026-12-11',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;
}

export class AdminUsersQuery extends CursorPageQuery {
  @ApiPropertyOptional({ description: 'Part of a name or a phone number' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 60)
  q?: string;

  @ApiPropertyOptional({ enum: Object.values(UserStatus) })
  @IsOptional()
  @IsEnum(UserStatus)
  status?: UserStatus;

  @ApiPropertyOptional({ enum: Object.values(Role) })
  @IsOptional()
  @IsEnum(Role)
  role?: Role;
}

export class UserStatusDto {
  @ApiProperty({ enum: SETTABLE_USER_STATUSES })
  @IsEnum(SETTABLE_USER_STATUSES)
  status!: SettableUserStatus;

  @ApiProperty({ description: 'Why, in the words the next person to read the log needs' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(3, 500)
  reason!: string;
}

export class LiftExclusionDto {
  @ApiProperty({ description: "Why it is being lifted, and the user's own request for it" })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(3, 500)
  reason!: string;
}

export class AuditLogsQuery extends CursorPageQuery {
  @ApiPropertyOptional({ example: 'Auction' })
  @IsOptional()
  @IsString()
  @Length(1, 40)
  entityType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 64)
  entityId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 64)
  actorId?: string;

  @ApiPropertyOptional({ example: 'USER_STATUS_CHANGED' })
  @IsOptional()
  @IsString()
  @Length(1, 60)
  action?: string;
}

/** Staff roles only: `POST /admin/staff` is not a way to create ordinary accounts. */
export const CREATABLE_STAFF_ROLES = [Role.SUPPORT, Role.ADMIN] as const;
export type CreatableStaffRole = (typeof CREATABLE_STAFF_ROLES)[number];

export class CreateStaffDto {
  @PhoneField()
  phone!: string;

  @ApiProperty()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 100)
  fullName!: string;

  @ApiProperty({ description: 'A first password, which they should change' })
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_PASSWORD_LENGTH)
  password!: string;

  @ApiProperty({ example: '1990-04-15' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'dateOfBirth must be YYYY-MM-DD' })
  dateOfBirth!: string;

  @ApiProperty({ enum: CREATABLE_STAFF_ROLES })
  @IsEnum(CREATABLE_STAFF_ROLES)
  role!: CreatableStaffRole;

  @ApiPropertyOptional({ enum: Object.values(Language), default: Language.en })
  @IsOptional()
  @IsEnum(Language)
  language?: Language;
}

export class StaffRoleDto {
  @ApiProperty({ enum: Object.values(Role), description: 'USER demotes them off the staff' })
  @IsEnum(Role)
  role!: Role;

  @ApiProperty()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(3, 500)
  reason!: string;
}
