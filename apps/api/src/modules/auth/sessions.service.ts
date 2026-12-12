import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import type { Session, User } from '@prisma/client';
import { ErrorCode, Role, STAFF_ROLES } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { Clock } from '../../common/clock';
import { parseDurationMs } from '../../common/duration';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import type { AccessTokenClaims, IssuedTokens, SessionContext } from './auth.types';

const REFRESH_TOKEN_BYTES = 32;

/** Longest `X-Device-Id` we will hash. A UUID is 36 characters. */
export const MAX_DEVICE_ID_LENGTH = 200;

/**
 * Sessions are a short-lived JWT plus a long-lived opaque refresh token. The refresh
 * token is 32 random bytes; only its SHA-256 hash is stored, and every refresh rotates
 * it. All rotations of one login share a `familyId`: if a token that was already
 * rotated turns up again, the whole family is revoked, because it was probably stolen.
 */
@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  /** Start a new session family — used by register, login and password reset. */
  async start(user: Pick<User, 'id' | 'role'>, context: SessionContext): Promise<IssuedTokens> {
    return this.createSession(user.id, user.role as Role, randomUUID(), context);
  }

  /** Exchange a refresh token for a fresh pair, rotating the old one out. */
  async rotate(refreshToken: string | undefined, context: SessionContext): Promise<IssuedTokens> {
    if (!refreshToken) throw this.invalidRefresh();

    const session = await this.prisma.session.findUnique({
      where: { tokenHash: this.hashToken(refreshToken) },
      include: { user: { select: { id: true, role: true, status: true } } },
    });

    if (!session) throw this.invalidRefresh();

    if (session.revokedAt !== null) {
      // This token was already rotated or revoked. Someone is replaying it.
      await this.revokeFamily(session.familyId);
      this.logger.warn(
        { familyId: session.familyId, userId: session.userId },
        'Refresh token reuse detected; session family revoked',
      );
      throw this.invalidRefresh();
    }

    if (session.expiresAt <= this.clock.now()) throw this.invalidRefresh();
    if (session.user.status !== 'ACTIVE') {
      await this.revokeFamily(session.familyId);
      throw new ApiError(ErrorCode.ACCOUNT_SUSPENDED, 'This account is not active');
    }

    const now = this.clock.now();
    await this.prisma.session.update({
      where: { id: session.id },
      data: { revokedAt: now },
    });

    return this.createSession(session.userId, session.user.role as Role, session.familyId, context);
  }

  /** Revoke exactly the session a refresh token belongs to. */
  async revokeByRefreshToken(refreshToken: string | undefined): Promise<boolean> {
    if (!refreshToken) return false;
    const result = await this.prisma.session.updateMany({
      where: { tokenHash: this.hashToken(refreshToken), revokedAt: null },
      data: { revokedAt: this.clock.now() },
    });
    return result.count > 0;
  }

  async revokeById(sessionId: string): Promise<boolean> {
    const result = await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: this.clock.now() },
    });
    return result.count > 0;
  }

  async revokeFamily(familyId: string): Promise<number> {
    const result = await this.prisma.session.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: this.clock.now() },
    });
    return result.count;
  }

  /** Sign everyone out — password reset, password change and `logout-all`. */
  async revokeAllForUser(userId: string, exceptSessionId?: string): Promise<number> {
    const result = await this.prisma.session.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}),
      },
      data: { revokedAt: this.clock.now() },
    });
    return result.count;
  }

  async findActive(sessionId: string): Promise<Session | null> {
    const session = await this.prisma.session.findUnique({ where: { id: sessionId } });
    if (!session || session.revokedAt !== null || session.expiresAt <= this.clock.now()) {
      return null;
    }
    return session;
  }

  hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private async createSession(
    userId: string,
    role: Role,
    familyId: string,
    context: SessionContext,
  ): Promise<IssuedTokens> {
    const refreshToken = randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + this.sessionTtlMs(role));

    const session = await this.prisma.session.create({
      data: {
        userId,
        familyId,
        tokenHash: this.hashToken(refreshToken),
        userAgent: context.userAgent?.slice(0, 500) ?? null,
        ip: context.ip ?? null,
        deviceHash: hashDeviceId(context.deviceId),
        expiresAt,
      },
    });

    const claims: AccessTokenClaims = { sub: userId, role, sid: session.id };

    return {
      accessToken: await this.jwt.signAsync(claims),
      refreshToken,
      csrfToken: randomBytes(32).toString('base64url'),
      sessionId: session.id,
      familyId: session.familyId,
    };
  }

  /**
   * How long one login lasts. Staff get `STAFF_SESSION_TTL` (8 hours): an admin tab
   * left open in a shop or an internet café must not still be signed in tomorrow.
   * A rotation keeps the role it was issued to, so a promoted account's session is
   * short only once it has been signed in again — which is why `changeRole` revokes
   * the sessions it affects.
   */
  private sessionTtlMs(role: Role): number {
    const setting = STAFF_ROLES.includes(role) ? 'STAFF_SESSION_TTL' : 'REFRESH_TOKEN_TTL';
    return parseDurationMs(this.config.get(setting));
  }

  private invalidRefresh(): ApiError {
    return new ApiError(
      ErrorCode.UNAUTHENTICATED,
      'Your session has expired. Please log in again.',
    );
  }
}

/**
 * Only the hash of a device identifier is kept. B13 counts how many accounts one
 * device has signed in to; it never needs the value the client sent, and a raw
 * identifier in the database would be one more thing to leak. An empty or
 * absurdly long header is treated as absent.
 */
export function hashDeviceId(deviceId: string | null | undefined): string | null {
  const value = deviceId?.trim();
  if (!value || value.length > MAX_DEVICE_ID_LENGTH) return null;
  return createHash('sha256').update(value).digest('hex');
}
