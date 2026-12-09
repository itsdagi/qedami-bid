import { SetMetadata } from '@nestjs/common';

export const SKIP_CSRF_KEY = 'auth:skipCsrf';

/**
 * Opt a route out of the CSRF check. Only for endpoints a browser never calls with
 * cookies — payment provider webhooks (B5), which authenticate by signature instead.
 */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF_KEY, true);
