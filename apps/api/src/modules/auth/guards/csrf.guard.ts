import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { ErrorCode } from '@qedami/shared';
import { ApiError } from '../../../common/errors/api-error';
import { SKIP_CSRF_KEY } from '../decorators/skip-csrf.decorator';
import {
  ACCESS_TOKEN_COOKIE,
  CSRF_HEADER,
  CSRF_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE,
} from '../cookies';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Double-submit CSRF: a non-GET request that authenticates with cookies must echo the
 * readable `csrf_token` cookie in the `X-CSRF-Token` header. Requests that carry no
 * auth cookie (a first-time login) and bearer-token requests (mobile apps) are exempt,
 * and so are routes marked `@SkipCsrf()` — payment webhooks, which prove themselves
 * with a provider signature instead.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;

    const request = context.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(request.method)) return true;

    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_CSRF_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    // Bearer tokens are not sent automatically by a browser, so CSRF does not apply.
    if (request.headers.authorization?.toLowerCase().startsWith('bearer ')) return true;

    const cookies = (request.cookies ?? {}) as Record<string, string>;
    const usesCookieAuth =
      Boolean(cookies[ACCESS_TOKEN_COOKIE]) || Boolean(cookies[REFRESH_TOKEN_COOKIE]);
    if (!usesCookieAuth) return true;

    const cookieToken = cookies[CSRF_TOKEN_COOKIE];
    const headerValue = request.headers[CSRF_HEADER];
    const headerToken = Array.isArray(headerValue) ? headerValue[0] : headerValue;

    if (!cookieToken || !headerToken || !equals(cookieToken, headerToken)) {
      throw new ApiError(
        ErrorCode.CSRF_FAILED,
        'Missing or invalid CSRF token. Reload the page and try again.',
      );
    }

    return true;
  }
}

function equals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
