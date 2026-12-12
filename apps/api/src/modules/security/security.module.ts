import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  getOptionsToken,
  getStorageToken,
  type ThrottlerModuleOptions,
} from '@nestjs/throttler';
import { CleanupJob } from './cleanup.job';
import { RateLimitGuard } from './rate-limit.guard';
import { RateLimitStorage } from './rate-limit.storage';
import { ALL_RATE_LIMIT_RULES } from './rate-limit.groups';

/**
 * The throttler's options, built from the specification's table. `setHeaders` is off
 * because `RateLimitGuard` writes its own: the library would add a per-group
 * `Retry-After-login` instead of the plain header the API promises.
 */
export const THROTTLER_OPTIONS: ThrottlerModuleOptions = {
  setHeaders: false,
  throttlers: ALL_RATE_LIMIT_RULES.map((rule) => ({
    name: rule.name,
    limit: rule.limit,
    ttl: rule.windowSeconds * 1000,
  })),
};

/**
 * Rate limits and housekeeping (B13).
 *
 * `ThrottlerModule.forRoot()` is not used: it would build its own storage provider,
 * and the two tokens it sets up are all `RateLimitGuard` needs. Providing them here
 * keeps the storage an ordinary injectable with `RateLimitService` behind it.
 *
 * Imported after `AuthModule` in `app.module.ts`, so the limiter runs once a request
 * has a principal — the bid and admin groups are counted per account, which cannot be
 * read before `JwtAuthGuard` has looked at the token.
 */
@Global()
@Module({
  providers: [
    RateLimitStorage,
    { provide: getOptionsToken(), useValue: THROTTLER_OPTIONS },
    { provide: getStorageToken(), useExisting: RateLimitStorage },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    CleanupJob,
  ],
  exports: [RateLimitStorage, CleanupJob],
})
export class SecurityModule {}
