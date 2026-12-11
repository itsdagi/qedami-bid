import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ErrorCode, UserStatus, type Role } from '@qedami/shared';
import { ApiError } from '../../../common/errors/api-error';
import { PrismaService } from '../../../infra/prisma.service';
import { ROLES_KEY } from '../decorators/roles.decorator';

/**
 * Global guard enforcing `@Roles(...)`. Routes without the decorator are unrestricted.
 *
 * Where a role *is* demanded, the token is not believed on its own. An access token
 * lives for fifteen minutes and carries the role it was signed with, so an admin
 * demoted or suspended a minute ago would otherwise keep the whole back office until
 * it expired. Every `@Roles` route in the application is a staff route, so the cost is
 * one indexed lookup on a low-traffic surface, and "signed out" means signed out:
 * B12's suspension and role change both revoke sessions, and this is what makes that
 * take effect.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;

    const required = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const principal = request.user;

    if (!principal) throw new ApiError(ErrorCode.UNAUTHENTICATED, 'Sign in to continue');

    const session = await this.prisma.session.findUnique({
      where: { id: principal.sessionId },
      select: {
        revokedAt: true,
        expiresAt: true,
        user: { select: { role: true, status: true } },
      },
    });

    if (!session || session.revokedAt !== null || session.expiresAt <= new Date()) {
      throw new ApiError(ErrorCode.UNAUTHENTICATED, 'Your session has ended. Please log in again.');
    }
    if (session.user.status !== UserStatus.ACTIVE) {
      throw new ApiError(ErrorCode.ACCOUNT_SUSPENDED, 'This account is not active');
    }

    const role = session.user.role as Role;
    // Keep the rest of the request working from the role we just checked.
    request.user = { ...principal, role };

    if (!required.includes(role)) {
      throw new ApiError(ErrorCode.FORBIDDEN, 'Your account may not do that');
    }
    return true;
  }
}
