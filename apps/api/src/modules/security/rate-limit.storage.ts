import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';
import { RateLimitService } from '../../infra/rate-limit.service';
import { RateLimitGroup } from './rate-limit.groups';

/**
 * The storage behind `@nestjs/throttler`, split in two.
 *
 * Named groups — login, bids, webhooks, admin — go to the `RateLimit` table in
 * Postgres, the same fixed-window counter B2 already uses for OTP throttling. That is
 * what makes a limit real on shared hosting: Passenger can run several copies of the
 * API and there is no Redis, so a counter in one process's memory would let an
 * attacker have the limit once per worker.
 *
 * The `default` group stays in process memory, through the throttler's own storage.
 * It guards against a client in a loop, not against somebody determined, and 120
 * writes a minute per address to Postgres would cost more than the guard is worth.
 * Cloudflare carries the matching edge rule (B15).
 */
/**
 * What `ThrottlerStorage.increment` must answer with. The library declares this type
 * but does not re-export it from its entry point, so it is written out here rather
 * than imported from a path inside `dist`.
 */
export interface RateLimitRecord {
  totalHits: number;
  /** Seconds until the window rolls. */
  timeToExpire: number;
  isBlocked: boolean;
  /** Seconds until the block lifts; 0 when the request was allowed. */
  timeToBlockExpire: number;
}

@Injectable()
export class RateLimitStorage implements ThrottlerStorage, OnApplicationShutdown {
  /** Process-memory counters for the default group, with the library's own sweeper. */
  private readonly memory = new ThrottlerStorageService();

  constructor(private readonly limits: RateLimitService) {}

  /**
   * `ttl` and `blockDuration` arrive in milliseconds. `blockDuration` is ignored for
   * the shared groups: a fixed window that refuses everything until it rolls is both
   * simpler to explain to a caller and exactly what `RateLimitService` already does.
   */
  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<RateLimitRecord> {
    if (throttlerName === RateLimitGroup.DEFAULT) {
      return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
    }

    const verdict = await this.limits.hit({
      key,
      limit,
      windowSeconds: Math.max(1, Math.round(ttl / 1000)),
    });

    // `retryAfterSeconds` is 0 while a request is allowed, so fall back to the window
    // for the `X-RateLimit-Reset` header the guard sets on a successful request.
    const secondsLeft =
      verdict.retryAfterSeconds > 0
        ? verdict.retryAfterSeconds
        : Math.max(1, Math.round(ttl / 1000));

    return {
      totalHits: verdict.count,
      timeToExpire: secondsLeft,
      isBlocked: !verdict.allowed,
      timeToBlockExpire: verdict.allowed ? 0 : secondsLeft,
    };
  }

  onApplicationShutdown(): void {
    this.memory.onApplicationShutdown();
  }
}
