/**
 * The route groups of the specification's rate-limit table, and how each one is keyed.
 *
 * `DEFAULT` applies to every route that names no group and is counted in process
 * memory: 120 requests a minute to one endpoint is a sanity bound, not a security
 * control, and a write to Postgres per request would cost more than it saves. The
 * narrower groups are counted in the `RateLimit` table instead, because they are the
 * ones an attacker aims at and Passenger may be running several copies of the API.
 *
 * `POST /auth/otp/request` is deliberately absent: B2 already throttles it by phone
 * *and* IP inside `OtpService`, with its own `OTP_RATE_LIMITED` answer and the resend
 * countdown the client shows. A second counter over the top of it would only make the
 * two disagree. It still carries `DEFAULT`.
 */
export const RateLimitGroup = {
  DEFAULT: 'default',
  LOGIN: 'login',
  BID: 'bid',
  WEBHOOK: 'webhook',
  ADMIN: 'admin',
} as const;
export type RateLimitGroup = (typeof RateLimitGroup)[keyof typeof RateLimitGroup];

/** What a group counts against. */
export const RateLimitKeyedBy = {
  /** The client address, taken from `X-Forwarded-For` through Express's `trust proxy`. */
  IP: 'ip',
  /** The signed-in account; falls back to the address when there is no session. */
  USER: 'user',
  /** The `:provider` path parameter of a webhook route. */
  PROVIDER: 'provider',
} as const;
export type RateLimitKeyedBy = (typeof RateLimitKeyedBy)[keyof typeof RateLimitKeyedBy];

export interface RateLimitGroupRule {
  name: RateLimitGroup;
  /** Requests allowed in a window. The first request past it is refused. */
  limit: number;
  windowSeconds: number;
  keyedBy: RateLimitKeyedBy;
  /** False for `DEFAULT`: process memory, swept by the throttler's own storage. */
  shared: boolean;
}

export const RATE_LIMIT_RULES: Record<RateLimitGroup, RateLimitGroupRule> = {
  default: {
    name: RateLimitGroup.DEFAULT,
    limit: 120,
    windowSeconds: 60,
    keyedBy: RateLimitKeyedBy.IP,
    shared: false,
  },
  login: {
    name: RateLimitGroup.LOGIN,
    limit: 10,
    windowSeconds: 60,
    keyedBy: RateLimitKeyedBy.IP,
    shared: true,
  },
  bid: {
    name: RateLimitGroup.BID,
    limit: 10,
    windowSeconds: 60,
    keyedBy: RateLimitKeyedBy.USER,
    shared: true,
  },
  webhook: {
    name: RateLimitGroup.WEBHOOK,
    limit: 600,
    windowSeconds: 60,
    keyedBy: RateLimitKeyedBy.PROVIDER,
    shared: true,
  },
  admin: {
    name: RateLimitGroup.ADMIN,
    limit: 300,
    windowSeconds: 60,
    keyedBy: RateLimitKeyedBy.USER,
    shared: true,
  },
};

export const ALL_RATE_LIMIT_RULES: RateLimitGroupRule[] = Object.values(RATE_LIMIT_RULES);
