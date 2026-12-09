import type { CookieOptions, Response } from 'express';
import { parseDurationMs } from '../../common/duration';
import type { AppConfigService } from '../../config';
import type { IssuedTokens } from './auth.types';

export const ACCESS_TOKEN_COOKIE = 'access_token';
export const REFRESH_TOKEN_COOKIE = 'refresh_token';
export const CSRF_TOKEN_COOKIE = 'csrf_token';
export const CSRF_HEADER = 'x-csrf-token';

/** The refresh token is only ever sent to the auth routes, never to the rest of the API. */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

function baseOptions(config: AppConfigService): CookieOptions {
  return {
    sameSite: 'lax',
    secure: config.isProduction,
    domain: config.get('COOKIE_DOMAIN'),
  };
}

export function setAuthCookies(
  res: Response,
  tokens: IssuedTokens,
  config: AppConfigService,
): void {
  const base = baseOptions(config);
  const accessMaxAge = parseDurationMs(config.get('ACCESS_TOKEN_TTL'));
  const refreshMaxAge = parseDurationMs(config.get('REFRESH_TOKEN_TTL'));

  res.cookie(ACCESS_TOKEN_COOKIE, tokens.accessToken, {
    ...base,
    httpOnly: true,
    path: '/',
    maxAge: accessMaxAge,
  });

  res.cookie(REFRESH_TOKEN_COOKIE, tokens.refreshToken, {
    ...base,
    httpOnly: true,
    path: REFRESH_COOKIE_PATH,
    maxAge: refreshMaxAge,
  });

  // Readable by the frontend on purpose: it echoes the value in the X-CSRF-Token header.
  res.cookie(CSRF_TOKEN_COOKIE, tokens.csrfToken, {
    ...base,
    httpOnly: false,
    path: '/',
    maxAge: refreshMaxAge,
  });
}

export function clearAuthCookies(res: Response, config: AppConfigService): void {
  const base = baseOptions(config);
  res.clearCookie(ACCESS_TOKEN_COOKIE, { ...base, httpOnly: true, path: '/' });
  res.clearCookie(REFRESH_TOKEN_COOKIE, {
    ...base,
    httpOnly: true,
    path: REFRESH_COOKIE_PATH,
  });
  res.clearCookie(CSRF_TOKEN_COOKIE, { ...base, httpOnly: false, path: '/' });
}
