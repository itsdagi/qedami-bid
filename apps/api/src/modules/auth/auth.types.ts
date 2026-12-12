import type { Role } from '@qedami/shared';

/** Claims carried by the short-lived access token. */
export interface AccessTokenClaims {
  sub: string;
  role: Role;
  sid: string;
}

/** What the guards attach to the request once a token checks out. */
export interface AuthPrincipal {
  id: string;
  role: Role;
  sessionId: string;
  /** True when the caller used `Authorization: Bearer`, which skips the CSRF check. */
  viaBearer: boolean;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  sessionId: string;
  familyId: string;
}

export interface SessionContext {
  userAgent?: string | null;
  ip?: string | null;
  /** Raw `X-Device-Id` header. Only its hash is stored (B13's shared-device signal). */
  deviceId?: string | null;
}
