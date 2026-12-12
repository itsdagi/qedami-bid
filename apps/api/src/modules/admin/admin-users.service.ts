import { Injectable, Logger } from '@nestjs/common';
import type { User } from '@prisma/client';
import {
  BidStatus,
  ErrorCode,
  Language,
  OPEN_ORDER_STATUSES,
  PaymentPurpose,
  PaymentStatus,
  Role,
  UserStatus,
} from '@qedami/shared';
import { Clock } from '../../common/clock';
import { ApiError } from '../../common/errors/api-error';
import { activeExclusionWhere } from '../../common/exclusion-window';
import { buildPage, pageSize, type Page } from '../../common/pagination';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { AuditAction, AuditEntity, AuditService } from '../audit';
import { isAdult, MIN_AGE_YEARS, parseBirthDate } from '../auth/age';
import { PasswordService } from '../auth/password.service';
import { SessionsService } from '../auth/sessions.service';
import { LimitsService } from '../limits/limits.service';
import { FraudService } from '../fraud/fraud.service';
import {
  toAdminUserDetail,
  toAdminUserListItem,
  type AdminUserDetail,
  type AdminUserListItem,
} from './admin.view';
import type {
  AdminUsersQuery,
  CreateStaffDto,
  SettableUserStatus,
  StaffRoleDto,
} from './dto';

export interface ActorContext {
  actorId: string;
  ip?: string | null;
}

/**
 * Accounts, from the support desk: finding one, reading it, suspending it, and
 * promoting or demoting staff.
 *
 * Two things run through all of it. Every write is audited with the staff member as
 * the actor and the reason they gave, because "why is this account suspended" is a
 * question somebody will ask months later. And anything that changes what an account
 * may do revokes its sessions, because the role and the status a request is judged
 * against travel in a token that was signed before the change.
 */
@Injectable()
export class AdminUsersService {
  private readonly logger = new Logger(AdminUsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly limits: LimitsService,
    private readonly sessions: SessionsService,
    private readonly passwords: PasswordService,
    private readonly audit: AuditService,
    private readonly fraud: FraudService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  // --- reads ----------------------------------------------------------------

  /**
   * `GET /admin/users?q=`. The search is a plain case-insensitive "contains" over the
   * name and the phone number: support is handed one of the two over the telephone,
   * and a digit typed without the country code should still find the account.
   */
  async list(query: AdminUsersQuery): Promise<Page<AdminUserListItem>> {
    const take = pageSize(query.limit);
    const q = query.q?.trim();

    const rows = await this.prisma.user.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        ...(query.role ? { role: query.role } : {}),
        ...(q
          ? {
              OR: [
                { fullName: { contains: q, mode: 'insensitive' as const } },
                { phone: { contains: q } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const page = buildPage(rows, take);
    return { data: page.data.map(toAdminUserListItem), meta: page.meta };
  }

  /**
   * One account, and the read is logged. The specification asks for that explicitly:
   * opening somebody's page is reading their name, number and history, so who looked
   * is part of the record.
   *
   * Note what is counted and not listed. The bid *count* is here; the amounts are
   * not, and must not be, while an auction they belong to is still open.
   */
  async find(userId: string, actor: ActorContext): Promise<AdminUserDetail> {
    const user = await this.require(userId);
    const now = this.clock.now();

    const [bidsConfirmed, paymentsPaid, orders, entryFees, activeExclusion, openOrders, sessions] =
      await Promise.all([
        this.prisma.bid.count({ where: { userId, status: BidStatus.CONFIRMED } }),
        this.prisma.payment.count({ where: { userId, status: PaymentStatus.PAID } }),
        this.prisma.order.count({ where: { userId } }),
        this.prisma.payment.aggregate({
          where: { userId, purpose: PaymentPurpose.ENTRY_FEE, status: PaymentStatus.PAID },
          _sum: { amountSantim: true },
        }),
        this.prisma.selfExclusion.findFirst({
          where: activeExclusionWhere(userId, now),
          orderBy: { startsAt: 'desc' },
        }),
        this.prisma.order.findMany({
          where: { userId, status: { in: OPEN_ORDER_STATUSES } },
          orderBy: { dueAt: 'asc' },
          select: {
            id: true,
            auctionId: true,
            status: true,
            totalSantim: true,
            dueAt: true,
          },
        }),
        this.prisma.session.findMany({
          where: { userId, revokedAt: null, expiresAt: { gt: now } },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        }),
      ]);

    await this.audit.record({
      actorId: actor.actorId,
      action: AuditAction.USER_VIEWED,
      entityType: AuditEntity.USER,
      entityId: userId,
      ip: actor.ip,
    });

    return toAdminUserDetail({
      user,
      counts: { bidsConfirmed, paymentsPaid, orders },
      entryFeesPaidSantim: entryFees._sum.amountSantim ?? 0,
      activeExclusion,
      limits: await this.limits.view(userId),
      fraudFlags: await this.fraud.summaryFor(userId),
      openOrders: openOrders.map((order) => ({
        id: order.id,
        auctionId: order.auctionId,
        status: order.status,
        totalSantim: order.totalSantim,
        dueAt: order.dueAt.toISOString(),
      })),
      sessions: {
        active: sessions.length,
        lastStartedAt: sessions[0]?.createdAt.toISOString() ?? null,
      },
    });
  }

  // --- writes ---------------------------------------------------------------

  /**
   * Suspend an account, or let it back in. `CLOSED` is not on offer: closing an
   * account is the holder's own decision and runs B3's path — sessions revoked, an
   * anonymisation job queued — and an admin setting the column by hand would skip all
   * of it. A closed account cannot be re-opened here either, for the same reason.
   */
  async setStatus(
    userId: string,
    status: SettableUserStatus,
    reason: string,
    actor: ActorContext,
  ): Promise<AdminUserListItem> {
    const user = await this.require(userId);

    if (user.status === UserStatus.CLOSED) {
      throw new ApiError(
        ErrorCode.FORBIDDEN,
        'A closed account cannot be re-opened; the holder closed it',
        { status: user.status },
      );
    }
    if (user.status === status) return toAdminUserListItem(user);

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.user.update({ where: { id: userId }, data: { status } });

      await this.audit.record(
        {
          actorId: actor.actorId,
          action: AuditAction.USER_STATUS_CHANGED,
          entityType: AuditEntity.USER,
          entityId: userId,
          before: { status: user.status },
          after: { status, reason },
          ip: actor.ip,
        },
        tx,
      );

      return row;
    });

    if (status === UserStatus.SUSPENDED) {
      // Otherwise the access token they are holding keeps working until it expires.
      const revoked = await this.sessions.revokeAllForUser(userId);
      this.logger.log(`Suspended user ${userId}; ${revoked} sessions signed out`);
    }

    return toAdminUserListItem(updated);
  }

  /**
   * A new staff account. Staff receive an SMS code on every login, so the number is
   * marked verified here: the admin creating the account is vouching for it, and an
   * unverified staff number would be a staff member who can never log in.
   *
   * It will not touch an existing account. Promoting somebody who already has one is
   * `changeRole`'s job, and quietly overwriting a real user's password and role from
   * this endpoint is exactly the mistake worth making impossible.
   */
  async createStaff(dto: CreateStaffDto, actor: ActorContext): Promise<AdminUserListItem> {
    const existing = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (existing) {
      throw new ApiError(
        ErrorCode.PHONE_TAKEN,
        'That number already has an account; change its role instead',
        { userId: existing.id },
      );
    }

    const dateOfBirth = parseBirthDate(dto.dateOfBirth);
    if (!dateOfBirth) throw ApiError.validation('dateOfBirth must be a real date, YYYY-MM-DD');

    const now = this.clock.now();
    if (!isAdult(dateOfBirth, now)) {
      throw new ApiError(ErrorCode.UNDER_AGE, `Staff must be ${MIN_AGE_YEARS} or older`);
    }

    await this.passwords.assertStrong(dto.password);
    const passwordHash = await this.passwords.hash(dto.password);

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.user.create({
        data: {
          phone: dto.phone,
          fullName: dto.fullName.trim(),
          passwordHash,
          dateOfBirth,
          language: dto.language ?? Language.en,
          role: dto.role,
          phoneVerifiedAt: now,
          termsVersion: this.config.get('TERMS_VERSION'),
          termsAcceptedAt: now,
        },
      });

      await this.audit.record(
        {
          actorId: actor.actorId,
          action: AuditAction.STAFF_CREATED,
          entityType: AuditEntity.USER,
          entityId: row.id,
          // Never the password, and never its hash.
          after: { role: dto.role, phone: dto.phone, fullName: row.fullName },
          ip: actor.ip,
        },
        tx,
      );

      return row;
    });

    return toAdminUserListItem(created);
  }

  /**
   * Promote or demote, including yourself: an admin stepping back should not have to
   * find a colleague first. One refusal stands in the way, and it is the one that
   * matters — the change must leave at least one active admin behind, or nobody can
   * ever promote anybody again and the back office is locked for good.
   *
   * Sessions are revoked either way, because the role is a claim in a token that has
   * already been signed and would otherwise keep the old answer for up to 15 minutes.
   */
  async changeRole(
    userId: string,
    dto: StaffRoleDto,
    actor: ActorContext,
  ): Promise<AdminUserListItem> {
    const user = await this.require(userId);
    if (user.role === dto.role) return toAdminUserListItem(user);

    if (user.role === Role.ADMIN && dto.role !== Role.ADMIN) {
      const othersLeft = await this.prisma.user.count({
        where: { role: Role.ADMIN, status: UserStatus.ACTIVE, id: { not: userId } },
      });
      if (othersLeft === 0) {
        throw new ApiError(
          ErrorCode.FORBIDDEN,
          'This is the last active admin; promote somebody else first',
        );
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.user.update({ where: { id: userId }, data: { role: dto.role } });

      await this.audit.record(
        {
          actorId: actor.actorId,
          action: AuditAction.STAFF_ROLE_CHANGED,
          entityType: AuditEntity.USER,
          entityId: userId,
          before: { role: user.role },
          after: { role: dto.role, reason: dto.reason },
          ip: actor.ip,
        },
        tx,
      );

      return row;
    });

    const revoked = await this.sessions.revokeAllForUser(userId);
    this.logger.log(`User ${userId} is now ${dto.role}; ${revoked} sessions signed out`);

    return toAdminUserListItem(updated);
  }

  private async require(userId: string): Promise<User> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw ApiError.notFound('User');
    return user;
  }
}
