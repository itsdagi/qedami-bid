import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { ErrorCode } from '@qedami/shared';
import { ApiError } from '../../../common/errors/api-error';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { ACCESS_TOKEN_COOKIE } from '../cookies';
import type { AccessTokenClaims } from '../auth.types';

/**
 * Global guard. Every route needs a valid access token unless it is marked `@Public()`.
 * The token may arrive in the `access_token` cookie (browsers) or as
 * `Authorization: Bearer` (future mobile apps).
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;

    const request = context.switchToHttp().getRequest<Request>();
    const bearer = readBearer(request);
    const token = bearer ?? readCookieToken(request);

    // A public route still gets its principal when a valid token is present,
    // so endpoints can tailor their answer to a signed-in reader.
    if (token) {
      try {
        const claims = await this.jwt.verifyAsync<AccessTokenClaims>(token);
        request.user = {
          id: claims.sub,
          role: claims.role,
          sessionId: claims.sid,
          viaBearer: bearer !== null,
        };
      } catch {
        request.user = undefined;
      }
    }

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    if (!request.user) {
      throw new ApiError(ErrorCode.UNAUTHENTICATED, 'Sign in to continue');
    }
    return true;
  }
}

function readBearer(request: Request): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && value ? value : null;
}

function readCookieToken(request: Request): string | null {
  const cookies = request.cookies as Record<string, string> | undefined;
  return cookies?.[ACCESS_TOKEN_COOKIE] ?? null;
}
