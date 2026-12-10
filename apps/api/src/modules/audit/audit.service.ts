import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infra/prisma.service';
import type { AuditAction, AuditEntity } from './audit.constants';

/** A Prisma client or a transaction client — an audit entry usually belongs inside one. */
export type PrismaLike = PrismaService | Prisma.TransactionClient;

export interface AuditEntry {
  /** The staff member who did it, or null when the system did (a timed job). */
  actorId?: string | null;
  action: AuditAction | string;
  entityType: AuditEntity | string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  ip?: string | null;
}

/**
 * The append-only log of everything staff and the system change. A database trigger
 * blocks UPDATE and DELETE on the table, so writes here are the only story it tells.
 *
 * B12 adds the admin endpoints that read it; B4 onwards write to it.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Record one entry. Pass `client` to join a transaction, so a change and its audit
   * entry stand or fall together.
   */
  async record(entry: AuditEntry, client: PrismaLike = this.prisma): Promise<void> {
    await client.auditLog.create({
      data: {
        actorId: entry.actorId ?? null,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        before: toJson(entry.before),
        after: toJson(entry.after),
        ip: entry.ip ?? null,
      },
    });
  }

  /** Entries for one entity, newest first. Used by tests now and by B12's admin API. */
  async forEntity(entityType: string, entityId: string, take = 50) {
    return this.prisma.auditLog.findMany({
      where: { entityType, entityId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }
}

/** `undefined` must stay absent; `null` is a real "there was nothing before". */
function toJson(value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.DbNull;
  return value as Prisma.InputJsonValue;
}
