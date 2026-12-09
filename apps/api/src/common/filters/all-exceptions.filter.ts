import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ErrorCode, type ApiErrorBody } from '@qedami/shared';

/**
 * Turns every thrown value into the one error shape the API promises:
 * `{ "error": { "code": "...", "message": "...", "details": {} } }`.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpError');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const { status, body } = this.toErrorBody(exception);

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        { requestId: request?.id, path: request?.url, err: serialiseError(exception) },
        'Unhandled error',
      );
    }

    if (request?.id) response.setHeader('X-Request-Id', String(request.id));
    response.status(status).json(body);
  }

  private toErrorBody(exception: unknown): { status: number; body: ApiErrorBody } {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const payload = exception.getResponse();

      // Already in our shape (thrown by ApiError).
      if (isApiErrorBody(payload)) {
        return { status, body: payload };
      }

      // NestJS built-ins: NotFoundException, BadRequestException from ValidationPipe, ...
      return {
        status,
        body: {
          error: {
            code: codeForStatus(status),
            message: messageFrom(payload, exception.message),
            ...(detailsFrom(payload) ? { details: detailsFrom(payload)! } : {}),
          },
        },
      };
    }

    // body-parser and other `http-errors` throwers: a plain Error carrying a status.
    const httpErrorStatus = statusOf(exception);
    if (httpErrorStatus && httpErrorStatus >= 400 && httpErrorStatus < 500) {
      return {
        status: httpErrorStatus,
        body: {
          error: {
            code: codeForStatus(httpErrorStatus),
            message:
              httpErrorStatus === HttpStatus.PAYLOAD_TOO_LARGE
                ? 'Request body is too large'
                : 'Could not read the request',
          },
        },
      };
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: {
        error: {
          code: ErrorCode.INTERNAL_ERROR,
          message: 'Something went wrong. Please try again.',
        },
      },
    };
  }
}

/** `http-errors` instances (body-parser, raw-body) expose `status` / `statusCode`. */
function statusOf(exception: unknown): number | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const candidate =
    (exception as { status?: unknown }).status ??
    (exception as { statusCode?: unknown }).statusCode;
  return typeof candidate === 'number' && Number.isInteger(candidate) ? candidate : null;
}

function isApiErrorBody(value: unknown): value is ApiErrorBody {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof (value as ApiErrorBody).error?.code === 'string'
  );
}

function codeForStatus(status: number): string {
  switch (status) {
    case HttpStatus.NOT_FOUND:
      return ErrorCode.NOT_FOUND;
    case HttpStatus.BAD_REQUEST:
      return ErrorCode.VALIDATION_FAILED;
    case HttpStatus.UNAUTHORIZED:
      return ErrorCode.UNAUTHENTICATED;
    case HttpStatus.FORBIDDEN:
      return ErrorCode.FORBIDDEN;
    case HttpStatus.TOO_MANY_REQUESTS:
      return ErrorCode.RATE_LIMITED;
    case HttpStatus.PAYLOAD_TOO_LARGE:
      return ErrorCode.VALIDATION_FAILED;
    default:
      return status >= 500 ? ErrorCode.INTERNAL_ERROR : `HTTP_${status}`;
  }
}

function messageFrom(payload: unknown, fallback: string): string {
  if (typeof payload === 'string') return payload;
  if (typeof payload === 'object' && payload !== null) {
    const message = (payload as { message?: unknown }).message;
    if (typeof message === 'string') return message;
    if (Array.isArray(message) && message.length > 0) return String(message[0]);
  }
  return fallback;
}

/** Validation errors arrive as `message: string[]`; keep them for the frontend. */
function detailsFrom(payload: unknown): Record<string, unknown> | undefined {
  if (typeof payload === 'object' && payload !== null) {
    const message = (payload as { message?: unknown }).message;
    if (Array.isArray(message)) return { fields: message };
  }
  return undefined;
}

function serialiseError(exception: unknown): Record<string, unknown> {
  if (exception instanceof Error) {
    return { name: exception.name, message: exception.message, stack: exception.stack };
  }
  return { value: String(exception) };
}
