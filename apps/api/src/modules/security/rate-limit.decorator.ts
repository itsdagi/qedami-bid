import { SetMetadata } from '@nestjs/common';
import type { RateLimitGroup } from './rate-limit.groups';

export const RATE_LIMIT_GROUP_KEY = 'security:rateLimitGroup';

/**
 * Count this route against a group other than `DEFAULT`. One group per route: the
 * guard applies exactly the one it finds, so a named group replaces the default
 * rather than adding to it.
 */
export const RateLimit = (group: RateLimitGroup) => SetMetadata(RATE_LIMIT_GROUP_KEY, group);
