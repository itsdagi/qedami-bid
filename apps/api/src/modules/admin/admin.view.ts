import type { SelfExclusion, User } from '@prisma/client';
import type { Language, Role, UserStatus } from '@qedami/shared';
import { toExclusionView, type ExclusionView } from '../limits/exclusions.service';
import type { LimitsView } from '../limits/limits.service';

/** One row of `GET /admin/users`. Who they are and whether they can play — no money. */
export interface AdminUserListItem {
  id: string;
  phone: string;
  fullName: string;
  role: Role;
  status: UserStatus;
  language: Language;
  phoneVerifiedAt: string | null;
  createdAt: string;
}

export function toAdminUserListItem(user: User): AdminUserListItem {
  return {
    id: user.id,
    phone: user.phone,
    fullName: user.fullName,
    role: user.role as Role,
    status: user.status as UserStatus,
    language: user.language as Language,
    phoneVerifiedAt: user.phoneVerifiedAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
  };
}

/**
 * The account page support works from. It answers "who is this, can they play, what
 * have they got open" and deliberately not "what have they bid": the counts are here
 * and the amounts are not, because a member of staff reading this page while an
 * auction is open must learn nothing that helps anybody win it.
 */
export interface AdminUserDetail extends AdminUserListItem {
  dateOfBirth: string;
  termsVersion: string;
  termsAcceptedAt: string;
  counts: {
    bidsConfirmed: number;
    paymentsPaid: number;
    orders: number;
  };
  /** Entry fees actually taken, which is the only money this account has spent with us. */
  entryFeesPaidSantim: number;
  activeExclusion: ExclusionView | null;
  limits: LimitsView;
  /** B13's open fraud flags. An open HIGH one is what keeps the account from winning. */
  fraudFlags: { open: number; openHigh: number };
  openOrders: AdminUserOrderRow[];
  sessions: { active: number; lastStartedAt: string | null };
}

export interface AdminUserOrderRow {
  id: string;
  auctionId: string;
  status: string;
  totalSantim: number;
  dueAt: string;
}

export interface AdminUserDetailInput {
  user: User;
  counts: AdminUserDetail['counts'];
  entryFeesPaidSantim: number;
  activeExclusion: SelfExclusion | null;
  limits: LimitsView;
  fraudFlags: AdminUserDetail['fraudFlags'];
  openOrders: AdminUserOrderRow[];
  sessions: AdminUserDetail['sessions'];
}

export function toAdminUserDetail(input: AdminUserDetailInput): AdminUserDetail {
  return {
    ...toAdminUserListItem(input.user),
    dateOfBirth: input.user.dateOfBirth.toISOString().slice(0, 10),
    termsVersion: input.user.termsVersion,
    termsAcceptedAt: input.user.termsAcceptedAt.toISOString(),
    counts: input.counts,
    entryFeesPaidSantim: input.entryFeesPaidSantim,
    activeExclusion: input.activeExclusion ? toExclusionView(input.activeExclusion) : null,
    limits: input.limits,
    fraudFlags: input.fraudFlags,
    openOrders: input.openOrders,
    sessions: input.sessions,
  };
}

/** One entry of the append-only log, as `GET /admin/audit-logs` returns it. */
export interface AuditLogView {
  id: string;
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  ip: string | null;
  createdAt: string;
}

export function toAuditLogView(row: {
  id: string;
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  ip: string | null;
  createdAt: Date;
}): AuditLogView {
  return {
    id: row.id,
    actorId: row.actorId,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    before: row.before ?? null,
    after: row.after ?? null,
    ip: row.ip,
    createdAt: row.createdAt.toISOString(),
  };
}
