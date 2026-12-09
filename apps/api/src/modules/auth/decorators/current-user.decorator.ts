import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthPrincipal } from '../auth.types';

/** The authenticated principal attached by `JwtAuthGuard`. */
export const CurrentUser = createParamDecorator(
  (data: keyof AuthPrincipal | undefined, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest<Request>();
    const user = request.user;
    if (!user) return undefined;
    return data ? user[data] : user;
  },
);
