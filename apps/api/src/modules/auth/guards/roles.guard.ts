import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ErrorCode, type Role } from '@qedami/shared';
import { ApiError } from '../../../common/errors/api-error';
import { ROLES_KEY } from '../decorators/roles.decorator';

/** Global guard enforcing `@Roles(...)`. Routes without the decorator are unrestricted. */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;

    const required = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const role = request.user?.role;

    if (!role) throw new ApiError(ErrorCode.UNAUTHENTICATED, 'Sign in to continue');
    if (!required.includes(role)) {
      throw new ApiError(ErrorCode.FORBIDDEN, 'Your account may not do that');
    }
    return true;
  }
}
