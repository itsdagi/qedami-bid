import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';

export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Gives every request a correlation id — reusing a trusted one from the edge when
 * present — and echoes it back so logs and bug reports line up.
 */
@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.headers[REQUEST_ID_HEADER];
    const candidate = Array.isArray(incoming) ? incoming[0] : incoming;
    const id = isSafeRequestId(candidate) ? candidate : randomUUID();

    req.id = id;
    res.setHeader('X-Request-Id', id);
    next();
  }
}

function isSafeRequestId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 128 && /^[\w.:-]+$/.test(value)
  );
}
