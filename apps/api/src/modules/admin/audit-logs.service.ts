import { Injectable } from '@nestjs/common';
import { buildPage, pageSize, type Page } from '../../common/pagination';
import { PrismaService } from '../../infra/prisma.service';
import { toAuditLogView, type AuditLogView } from './admin.view';
import type { AuditLogsQuery } from './dto';

/**
 * Reading the append-only log. There is no write here and no delete: `AuditService`
 * is the only way in, and a database trigger blocks UPDATE and DELETE on the table,
 * so what this returns is what happened.
 */
@Injectable()
export class AuditLogsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: AuditLogsQuery): Promise<Page<AuditLogView>> {
    const take = pageSize(query.limit);

    const rows = await this.prisma.auditLog.findMany({
      where: {
        ...(query.entityType ? { entityType: query.entityType } : {}),
        ...(query.entityId ? { entityId: query.entityId } : {}),
        ...(query.actorId ? { actorId: query.actorId } : {}),
        ...(query.action ? { action: query.action } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const page = buildPage(rows, take);
    return { data: page.data.map(toAuditLogView), meta: page.meta };
  }
}
