import { ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  normalizeIp,
  type ThrottlerModuleOptions,
  type ThrottlerRequest,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { ErrorCode } from '@qedami/shared';
import { API_PREFIX } from '../../common/api.constants';
import { ApiError } from '../../common/errors/api-error';
import { AppConfigService } from '../../config';
import { RATE_LIMIT_GROUP_KEY } from './rate-limit.decorator';
import {
  RATE_LIMIT_RULES,
  RateLimitGroup,
  RateLimitKeyedBy,
  type RateLimitGroupRule,
} from './rate-limit.groups';

/**
 * The global rate limiter.
 *
 * `ThrottlerGuard` normally applies every configured throttler to every request and
 * expects routes to opt out one by one. The specification's table is the other way
 * round — one group per route group — so `canActivate` picks the single rule that
 * applies and counts the request against that alone. Everything else is inherited:
 * the options parsing, and the `ThrottlerStorage` interface that `RateLimitStorage`
 * implements over the `RateLimit` table.
 *
 * The answer over a limit is the API's own envelope, 429 `RATE_LIMITED`, with
 * `Retry-After` in seconds.
 */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    reflector: Reflector,
    private readonly config: AppConfigService,
  ) {
    super(options, storage, reflector);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    if (!this.config.get('RATE_LIMITS_ENABLED')) return true;
    if (!this.throttlers) await this.onModuleInit();

    const rule = this.ruleFor(context);
    const throttler = this.throttlers.find((candidate) => candidate.name === rule.name);
    if (!throttler) return true;

    return this.handleRequest({
      context,
      limit: rule.limit,
      ttl: rule.windowSeconds * 1000,
      throttler,
      blockDuration: rule.windowSeconds * 1000,
      getTracker: () => this.trackerFor(context, rule),
      generateKey: (_context, tracker) => this.keyFor(context, rule, tracker),
    });
  }

  /**
   * Count the request and answer. Replaces the inherited version only to control the
   * headers and the exception: the library sets `Retry-After-<group>` for a named
   * throttler, and the specification asks for a plain `Retry-After`.
   */
  protected async handleRequest(request: ThrottlerRequest): Promise<boolean> {
    const { context, limit, ttl, throttler, blockDuration, getTracker, generateKey } = request;
    const response = context.switchToHttp().getResponse<Response>();

    // `name` is filled in by `onModuleInit`; the type keeps it optional.
    const name = throttler.name ?? RateLimitGroup.DEFAULT;
    const tracker = await getTracker(context.switchToHttp().getRequest(), context);
    const key = generateKey(context, tracker, name);

    const record = await this.storageService.increment(key, ttl, limit, blockDuration, name);

    if (record.isBlocked) {
      const retryAfter = Math.max(1, record.timeToBlockExpire);
      response.setHeader('Retry-After', retryAfter);
      throw new ApiError(ErrorCode.RATE_LIMITED, 'Too many requests. Please wait a moment.', {
        retryAfterSeconds: retryAfter,
        limit,
        windowSeconds: Math.round(ttl / 1000),
      });
    }

    response.setHeader('X-RateLimit-Limit', limit);
    response.setHeader('X-RateLimit-Remaining', Math.max(0, limit - record.totalHits));
    response.setHeader('X-RateLimit-Reset', record.timeToExpire);
    return true;
  }

  /**
   * The group named on the handler or its controller; failing that, `ADMIN` for
   * anything under `/admin`, and `DEFAULT` for the rest.
   *
   * The admin group is matched by path rather than by a decorator on purpose. It is a
   * whole surface rather than one route, the staff controllers are spread over five
   * modules, and a new one that forgot the decorator would silently fall back to the
   * wider limit. A path cannot be forgotten.
   */
  private ruleFor(context: ExecutionContext): RateLimitGroupRule {
    const named = this.reflector.getAllAndOverride<RateLimitGroup>(RATE_LIMIT_GROUP_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (named) return RATE_LIMIT_RULES[named];

    const request = context.switchToHttp().getRequest<Request>();
    if (isAdminPath(request.path)) return RATE_LIMIT_RULES[RateLimitGroup.ADMIN];

    return RATE_LIMIT_RULES[RateLimitGroup.DEFAULT];
  }

  private trackerFor(context: ExecutionContext, rule: RateLimitGroupRule): string {
    const request = context.switchToHttp().getRequest<Request>();
    const ip = normalizeIp(request.ip ?? '', this.ipv6SubnetPrefix);

    switch (rule.keyedBy) {
      case RateLimitKeyedBy.USER:
        // An anonymous caller on a user-keyed route is counted by address instead;
        // the guards reject it anyway, and the counter must not become global.
        return request.user ? `u:${request.user.id}` : `ip:${ip}`;
      case RateLimitKeyedBy.PROVIDER:
        return `p:${providerOf(request)}`;
      default:
        return `ip:${ip}`;
    }
  }

  /**
   * One counter per group, not per endpoint — "admin: 300 per minute per user" is a
   * budget for the whole back office. `DEFAULT` is the exception: it keeps the
   * library's per-endpoint key, so one chatty poll cannot spend a visitor's whole
   * allowance for every other route.
   */
  private keyFor(context: ExecutionContext, rule: RateLimitGroupRule, tracker: string): string {
    if (rule.name === RateLimitGroup.DEFAULT) {
      const where = `${context.getClass().name}.${context.getHandler().name}`;
      return `rl:${rule.name}:${where}:${tracker}`;
    }
    return `rl:${rule.name}:${tracker}`;
  }
}

const ADMIN_PATH_PREFIX = `/${API_PREFIX}/admin`;

/** `/api/v1/admin`, and `/api/v1/admin/...` — but not `/api/v1/administrators`. */
function isAdminPath(path: string): boolean {
  return path === ADMIN_PATH_PREFIX || path.startsWith(`${ADMIN_PATH_PREFIX}/`);
}

/** Webhook routes are `POST /payments/webhooks/:provider`. */
function providerOf(request: Request): string {
  const params = request.params as Record<string, string> | undefined;
  const provider = params?.provider;
  return provider && /^[\w-]{1,32}$/.test(provider) ? provider.toUpperCase() : 'UNKNOWN';
}
