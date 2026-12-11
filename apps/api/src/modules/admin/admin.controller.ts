import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Role } from '@qedami/shared';
import type { Page } from '../../common/pagination';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import type { AuthPrincipal } from '../auth/auth.types';
import { ExclusionsService } from '../limits/exclusions.service';
import { AdminUsersService, type ActorContext } from './admin-users.service';
import { AuditLogsService } from './audit-logs.service';
import { MetricsService, type MetricsView } from './metrics.service';
import type { AdminUserDetail, AdminUserListItem, AuditLogView } from './admin.view';
import {
  AdminUsersQuery,
  AuditLogsQuery,
  CreateStaffDto,
  LiftExclusionDto,
  MetricsQuery,
  StaffRoleDto,
  UserStatusDto,
} from './dto';

/** Nothing under `/admin` is cacheable, and none of it belongs in a shared cache. */
const PRIVATE = 'no-store';

@ApiTags('admin: dashboard')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/metrics')
export class AdminMetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Revenue, bids and new users over a window, plus what is waiting' })
  summary(@Query() query: MetricsQuery): Promise<MetricsView> {
    return this.metrics.summary(query.from, query.to);
  }
}

/**
 * Accounts. `SUPPORT` reads and `ADMIN` writes, which is the one place in the admin
 * API where the two roles see the same path differently: answering the telephone
 * needs the account page, and suspending somebody is a decision.
 */
@ApiTags('admin: users')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.SUPPORT, Role.ADMIN)
@Controller('admin/users')
export class AdminUsersController {
  constructor(
    private readonly users: AdminUsersService,
    private readonly exclusions: ExclusionsService,
  ) {}

  @Get()
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Find an account by name or phone number' })
  list(@Query() query: AdminUsersQuery): Promise<Page<AdminUserListItem>> {
    return this.users.list(query);
  }

  @Get(':id')
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'One account — the read is written to the audit log' })
  find(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<AdminUserDetail> {
    return this.users.find(id, actorOf(principal, req));
  }

  @Patch(':id/status')
  @Roles(Role.ADMIN)
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Suspend an account or let it back in, with a reason' })
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UserStatusDto,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<AdminUserListItem> {
    return this.users.setStatus(id, dto.status, dto.reason, actorOf(principal, req));
  }

  /**
   * B10's rule, with a route at last: only after six months, only with a reason, and
   * only ever by staff. The rule itself lives in `ExclusionsService`, beside the one
   * that stops a user shortening their own break.
   */
  @Post(':id/exclusion/lift')
  @HttpCode(200)
  @Roles(Role.ADMIN)
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Lift a self-exclusion at the holder’s written request' })
  async liftExclusion(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LiftExclusionDto,
    @CurrentUser('id') actorId: string,
  ): Promise<{ lifted: true }> {
    await this.exclusions.lift(id, actorId, dto.reason);
    return { lifted: true };
  }
}

@ApiTags('admin: users')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/staff')
export class AdminStaffController {
  constructor(private readonly users: AdminUsersService) {}

  @Post()
  @HttpCode(201)
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Create a SUPPORT or ADMIN account' })
  create(
    @Body() dto: CreateStaffDto,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<AdminUserListItem> {
    return this.users.createStaff(dto, actorOf(principal, req));
  }

  @Patch(':id/role')
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Promote or demote an account; its sessions are signed out' })
  changeRole(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StaffRoleDto,
    @CurrentUser() principal: AuthPrincipal,
    @Req() req: Request,
  ): Promise<AdminUserListItem> {
    return this.users.changeRole(id, dto, actorOf(principal, req));
  }
}

@ApiTags('admin: audit')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/audit-logs')
export class AdminAuditController {
  constructor(private readonly logs: AuditLogsService) {}

  @Get()
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'The append-only log, newest first' })
  list(@Query() query: AuditLogsQuery): Promise<Page<AuditLogView>> {
    return this.logs.list(query);
  }
}

function actorOf(principal: AuthPrincipal, req: Request): ActorContext {
  return { actorId: principal.id, ip: req.ip ?? null };
}
