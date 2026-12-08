import { HttpException } from '@nestjs/common';
import { ERROR_STATUS, ErrorCode, type ApiErrorBody } from '@qedami/shared';

/**
 * The only exception type the API throws on purpose. It carries a stable code the
 * frontend can translate, and the HTTP status comes from the shared code table.
 */
export class ApiError extends HttpException {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message?: string,
    details?: Record<string, unknown>,
    status?: number,
  ) {
    const httpStatus = status ?? ERROR_STATUS[code] ?? 400;
    const body: ApiErrorBody = {
      error: {
        code,
        message: message ?? defaultMessage(code),
        ...(details ? { details } : {}),
      },
    };
    super(body, httpStatus);
    this.code = code;
    this.details = details;
  }

  static notFound(what = 'Resource', details?: Record<string, unknown>): ApiError {
    return new ApiError(ErrorCode.NOT_FOUND, `${what} not found`, details);
  }

  static validation(message: string, details?: Record<string, unknown>): ApiError {
    return new ApiError(ErrorCode.VALIDATION_FAILED, message, details);
  }

  static forbidden(message = 'You may not do that', details?: Record<string, unknown>): ApiError {
    return new ApiError(ErrorCode.FORBIDDEN, message, details);
  }

  static unauthenticated(message = 'Sign in to continue'): ApiError {
    return new ApiError(ErrorCode.UNAUTHENTICATED, message);
  }
}

function defaultMessage(code: ErrorCode): string {
  return code
    .toLowerCase()
    .split('_')
    .join(' ')
    .replace(/^./, (c) => c.toUpperCase());
}
