import 'express';

declare global {
  namespace Express {
    interface Request {
      /** Correlation id set by RequestIdMiddleware and echoed as `X-Request-Id`. */
      id?: string;
      /** Raw body, kept for payment webhook signature checks (B5). */
      rawBody?: Buffer;
      /** Set by JwtAuthGuard once an access token checks out. */
      user?: import('../modules/auth/auth.types').AuthPrincipal;
    }
  }
}

export {};
