import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RequestMethod } from '@nestjs/common';
import type { Params } from 'nestjs-pino';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { maskPhone } from '@qedami/shared';
import type { AppConfigService } from '../config';

/**
 * Logging rules: JSON lines, one file per day under LOG_DIR in production, pretty
 * output in development. Secrets never reach the log — OTP codes, passwords, tokens
 * and raw payment callbacks are redacted, and phone numbers are masked.
 */
export function buildLoggerOptions(config: AppConfigService): Params {
  const isProduction = config.isProduction;
  const level = config.isTest ? 'silent' : config.get('LOG_LEVEL');

  return {
    // nestjs-pino defaults to the bare '*' path, which path-to-regexp v8 rejects and
    // Nest only auto-converts with a warning per middleware. Spell it out instead.
    forRoutes: [{ path: '{*path}', method: RequestMethod.ALL }],
    pinoHttp: {
      level,
      genReqId: (req: IncomingMessage, res: ServerResponse) => {
        const existing = (req as IncomingMessage & { id?: string }).id;
        const id = existing ?? randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      autoLogging: {
        ignore: (req: IncomingMessage) => req.url === '/api/v1/health',
      },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["x-csrf-token"]',
          'res.headers["set-cookie"]',
          'req.body.password',
          'req.body.newPassword',
          'req.body.currentPassword',
          'req.body.code',
          'req.body.token',
          '*.passwordHash',
          '*.codeHash',
          '*.tokenHash',
          'payload',
        ],
        censor: '[redacted]',
      },
      serializers: {
        req(req: { method: string; url: string; id: string; remoteAddress?: string }) {
          return { id: req.id, method: req.method, url: req.url };
        },
        user(user: { id: string; phone?: string; role?: string }) {
          return {
            id: user.id,
            phone: user.phone ? maskPhone(user.phone) : undefined,
            role: user.role,
          };
        },
      },
      transport: isProduction
        ? {
            target: 'pino-roll',
            options: {
              file: join(config.get('LOG_DIR'), 'app.log'),
              frequency: 'daily',
              dateFormat: 'yyyy-MM-dd',
              mkdir: true,
              limit: { count: 14 },
            },
          }
        : config.isTest
          ? undefined
          : {
              target: 'pino-pretty',
              options: { singleLine: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
            },
    },
  };
}
