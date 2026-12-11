import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ApiError } from '../../../common/errors/api-error';
import { PrismaService } from '../../../infra/prisma.service';
import { CsrfGuard } from './csrf.guard';
import { RolesGuard } from './roles.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import type { AccessTokenClaims } from '../auth.types';

interface FakeRequest {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  cookies?: Record<string, string>;
  user?: unknown;
}

function contextFor(request: FakeRequest): ExecutionContext {
  request.method ??= 'POST';
  request.headers ??= {};
  request.cookies ??= {};

  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => function handler() {},
    getClass: () => class Handler {},
  } as unknown as ExecutionContext;
}

function reflectorReturning(value: unknown): Reflector {
  return { getAllAndOverride: () => value } as unknown as Reflector;
}

async function codeOf(run: () => unknown): Promise<string> {
  try {
    await run();
    return 'NO_ERROR';
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    const body = (error as ApiError).getResponse() as { error: { code: string } };
    return body.error.code;
  }
}

describe('CsrfGuard', () => {
  const guard = () => new CsrfGuard(reflectorReturning(undefined));

  it('lets safe methods through', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(guard().canActivate(contextFor({ method, cookies: { access_token: 'a' } }))).toBe(
        true,
      );
    }
  });

  it('lets a request with no auth cookie through, so a first login can happen', () => {
    expect(guard().canActivate(contextFor({}))).toBe(true);
  });

  it('lets a bearer request through, because a browser never sends one by itself', () => {
    const context = contextFor({
      headers: { authorization: 'Bearer token' },
      cookies: { access_token: 'a', csrf_token: 'c' },
    });
    expect(guard().canActivate(context)).toBe(true);
  });

  it('rejects a cookie request with no header', async () => {
    const context = contextFor({ cookies: { access_token: 'a', csrf_token: 'c' } });
    await expect(codeOf(() => guard().canActivate(context))).resolves.toBe('CSRF_FAILED');
  });

  it('rejects a header that does not match the cookie, whatever its length', async () => {
    for (const header of ['d', 'wrong-and-longer', '']) {
      const context = contextFor({
        cookies: { refresh_token: 'r', csrf_token: 'the-real-token' },
        headers: { 'x-csrf-token': header },
      });
      await expect(codeOf(() => guard().canActivate(context))).resolves.toBe('CSRF_FAILED');
    }
  });

  it('accepts a header that matches the cookie', () => {
    const context = contextFor({
      cookies: { access_token: 'a', csrf_token: 'the-real-token' },
      headers: { 'x-csrf-token': 'the-real-token' },
    });
    expect(guard().canActivate(context)).toBe(true);
  });

  it('skips routes marked @SkipCsrf(), which prove themselves another way', () => {
    const skipping = new CsrfGuard(reflectorReturning(true));
    const context = contextFor({ cookies: { access_token: 'a' } });
    expect(skipping.canActivate(context)).toBe(true);
  });
});

describe('RolesGuard', () => {
  /**
   * The guard re-reads the session on a role-guarded route, so the fake stands in for
   * one row: who the account is now, not who the token says it was.
   */
  function prismaReturning(
    session:
      | { revokedAt: Date | null; expiresAt: Date; user: { role: string; status: string } }
      | null,
  ): PrismaService {
    return {
      session: { findUnique: async () => session },
    } as unknown as PrismaService;
  }

  const live = (role: string, status = 'ACTIVE') => ({
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    user: { role, status },
  });

  const principal = { id: 'u1', role: 'ADMIN', sessionId: 's1', viaBearer: false };

  it('lets a route with no @Roles() through without touching the database', async () => {
    const guard = new RolesGuard(reflectorReturning(undefined), prismaReturning(null));
    await expect(guard.canActivate(contextFor({}))).resolves.toBe(true);
  });

  it('demands a signed-in caller when roles are required', async () => {
    const guard = new RolesGuard(reflectorReturning(['ADMIN']), prismaReturning(live('ADMIN')));
    await expect(codeOf(() => guard.canActivate(contextFor({})))).resolves.toBe('UNAUTHENTICATED');
  });

  it('refuses a caller whose role is not in the list', async () => {
    const guard = new RolesGuard(reflectorReturning(['ADMIN']), prismaReturning(live('USER')));
    const context = contextFor({ user: { ...principal, role: 'USER' } });
    await expect(codeOf(() => guard.canActivate(context))).resolves.toBe('FORBIDDEN');
  });

  it('admits a caller whose role is in the list', async () => {
    const guard = new RolesGuard(
      reflectorReturning(['ADMIN', 'SUPPORT']),
      prismaReturning(live('SUPPORT')),
    );
    await expect(
      guard.canActivate(contextFor({ user: { ...principal, role: 'SUPPORT' } })),
    ).resolves.toBe(true);
  });

  it('believes the database, not the token: a demoted admin is refused at once', async () => {
    // The token still says ADMIN; the account was demoted a minute ago.
    const guard = new RolesGuard(reflectorReturning(['ADMIN']), prismaReturning(live('SUPPORT')));
    const request: FakeRequest = { user: { ...principal } };

    await expect(codeOf(() => guard.canActivate(contextFor(request)))).resolves.toBe('FORBIDDEN');
    expect(request.user).toMatchObject({ role: 'SUPPORT' });
  });

  it('refuses a suspended account holding a valid token', async () => {
    const guard = new RolesGuard(
      reflectorReturning(['ADMIN']),
      prismaReturning(live('ADMIN', 'SUSPENDED')),
    );
    await expect(codeOf(() => guard.canActivate(contextFor({ user: { ...principal } })))).resolves.toBe(
      'ACCOUNT_SUSPENDED',
    );
  });

  it('refuses a session that has been revoked, or has expired', async () => {
    const revoked = new RolesGuard(
      reflectorReturning(['ADMIN']),
      prismaReturning({ ...live('ADMIN'), revokedAt: new Date() }),
    );
    await expect(
      codeOf(() => revoked.canActivate(contextFor({ user: { ...principal } }))),
    ).resolves.toBe('UNAUTHENTICATED');

    const expired = new RolesGuard(
      reflectorReturning(['ADMIN']),
      prismaReturning({ ...live('ADMIN'), expiresAt: new Date(Date.now() - 1000) }),
    );
    await expect(
      codeOf(() => expired.canActivate(contextFor({ user: { ...principal } }))),
    ).resolves.toBe('UNAUTHENTICATED');

    const gone = new RolesGuard(reflectorReturning(['ADMIN']), prismaReturning(null));
    await expect(
      codeOf(() => gone.canActivate(contextFor({ user: { ...principal } }))),
    ).resolves.toBe('UNAUTHENTICATED');
  });
});

describe('JwtAuthGuard', () => {
  const jwt = new JwtService({ secret: 'guard-spec-secret', signOptions: { expiresIn: 900 } });
  const claims: AccessTokenClaims = { sub: 'user-1', role: 'USER', sid: 'session-1' };

  it('reads the token from the access_token cookie', async () => {
    const guard = new JwtAuthGuard(reflectorReturning(undefined), jwt);
    const request: FakeRequest = { cookies: { access_token: await jwt.signAsync(claims) } };

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(request.user).toEqual({
      id: 'user-1',
      role: 'USER',
      sessionId: 'session-1',
      viaBearer: false,
    });
  });

  it('reads the token from an Authorization header and remembers that it did', async () => {
    const guard = new JwtAuthGuard(reflectorReturning(undefined), jwt);
    const token = await jwt.signAsync(claims);
    const request: FakeRequest = { headers: { authorization: `Bearer ${token}` } };

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(request.user).toMatchObject({ id: 'user-1', viaBearer: true });
  });

  it('refuses a request with no token', async () => {
    const guard = new JwtAuthGuard(reflectorReturning(undefined), jwt);
    await expect(codeOf(() => guard.canActivate(contextFor({})))).resolves.toBe('UNAUTHENTICATED');
  });

  it('refuses a token signed with another key', async () => {
    const guard = new JwtAuthGuard(reflectorReturning(undefined), jwt);
    const other = new JwtService({ secret: 'a-different-secret' });
    const request: FakeRequest = { cookies: { access_token: await other.signAsync(claims) } };

    await expect(codeOf(() => guard.canActivate(contextFor(request)))).resolves.toBe(
      'UNAUTHENTICATED',
    );
    expect(request.user).toBeUndefined();
  });

  it('refuses an expired token', async () => {
    const guard = new JwtAuthGuard(reflectorReturning(undefined), jwt);
    const expired = await jwt.signAsync(claims, { expiresIn: -10 });

    await expect(
      codeOf(() => guard.canActivate(contextFor({ cookies: { access_token: expired } }))),
    ).resolves.toBe('UNAUTHENTICATED');
  });

  it('lets a public route through, but still attaches a principal when a token is present', async () => {
    const guard = new JwtAuthGuard(reflectorReturning(true), jwt);

    const anonymous: FakeRequest = {};
    await expect(guard.canActivate(contextFor(anonymous))).resolves.toBe(true);
    expect(anonymous.user).toBeUndefined();

    const signedIn: FakeRequest = { cookies: { access_token: await jwt.signAsync(claims) } };
    await expect(guard.canActivate(contextFor(signedIn))).resolves.toBe(true);
    expect(signedIn.user).toMatchObject({ id: 'user-1' });
  });
});
