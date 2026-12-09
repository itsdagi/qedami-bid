import { Injectable } from '@nestjs/common';
import { Clock } from '../common/clock';
import { PrismaService } from './prisma.service';

export interface RateLimitVerdict {
  /** False when this request is over the limit. */
  allowed: boolean;
  /** How many requests have been counted in the current window, this one included. */
  count: number;
  limit: number;
  /** Seconds until the window resets. 0 when the request was allowed. */
  retryAfterSeconds: number;
}

export interface RateLimitRule {
  key: string;
  limit: number;
  windowSeconds: number;
}

/**
 * Fixed-window counters kept in Postgres, not in process memory: Passenger may run
 * several copies of the API and there is no Redis on shared hosting. One atomic
 * upsert does the whole window-roll-and-increment, so two processes cannot both
 * believe they were first.
 *
 * B2 uses it for OTP throttling and the login lockout; B13 builds the global
 * throttler storage on the same table.
 */
@Injectable()
export class RateLimitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  /** Count this request against `rule` and say whether it is allowed. */
  async hit(rule: RateLimitRule): Promise<RateLimitVerdict> {
    const now = this.clock.now();

    const rows = await this.prisma.$queryRaw<{ count: number; windowStart: Date }[]>`
      INSERT INTO "RateLimit" ("key", "windowStart", "count", "expiresAt")
      VALUES (
        ${rule.key},
        ${now},
        1,
        ${new Date(now.getTime() + rule.windowSeconds * 1000)}
      )
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE
          WHEN "RateLimit"."windowStart" + make_interval(secs => ${rule.windowSeconds}::double precision) <= ${now}
          THEN 1
          ELSE "RateLimit"."count" + 1
        END,
        "windowStart" = CASE
          WHEN "RateLimit"."windowStart" + make_interval(secs => ${rule.windowSeconds}::double precision) <= ${now}
          THEN ${now}
          ELSE "RateLimit"."windowStart"
        END,
        "expiresAt" = CASE
          WHEN "RateLimit"."windowStart" + make_interval(secs => ${rule.windowSeconds}::double precision) <= ${now}
          THEN ${new Date(now.getTime() + rule.windowSeconds * 1000)}
          ELSE "RateLimit"."expiresAt"
        END
      RETURNING "count", "windowStart"
    `;

    const row = rows[0];
    const count = Number(row?.count ?? 1);
    const windowStart = row?.windowStart ?? now;
    const resetsAtMs = windowStart.getTime() + rule.windowSeconds * 1000;
    const allowed = count <= rule.limit;

    return {
      allowed,
      count,
      limit: rule.limit,
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((resetsAtMs - now.getTime()) / 1000)),
    };
  }

  /** Apply several rules in order, stopping at the first that blocks. */
  async hitAll(rules: RateLimitRule[]): Promise<RateLimitVerdict & { rule: RateLimitRule }> {
    let last: (RateLimitVerdict & { rule: RateLimitRule }) | undefined;

    for (const rule of rules) {
      const verdict = { ...(await this.hit(rule)), rule };
      if (!verdict.allowed) return verdict;
      last = verdict;
    }

    // Every rule passed; report the last one.
    return (
      last ?? {
        allowed: true,
        count: 0,
        limit: 0,
        retryAfterSeconds: 0,
        rule: { key: '', limit: 0, windowSeconds: 0 },
      }
    );
  }

  /** Read a counter without touching it. */
  async peek(key: string): Promise<{ count: number; windowStart: Date } | null> {
    const row = await this.prisma.rateLimit.findUnique({ where: { key } });
    return row ? { count: row.count, windowStart: row.windowStart } : null;
  }

  /** Forget a counter — used after a successful login clears the lockout. */
  async reset(key: string): Promise<void> {
    await this.prisma.rateLimit.deleteMany({ where: { key } });
  }

  /** Housekeeping for the daily cleanup job (B13). */
  async deleteExpired(): Promise<number> {
    const result = await this.prisma.rateLimit.deleteMany({
      where: { expiresAt: { lt: this.clock.now() } },
    });
    return result.count;
  }
}
