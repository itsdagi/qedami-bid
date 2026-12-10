import pino from 'pino';
import { RequestMethod } from '@nestjs/common';
import { Writable } from 'node:stream';
import type { AppConfigService } from '../config';
import { buildLoggerOptions } from './logger.config';

function fakeConfig(overrides: Partial<Record<string, unknown>> = {}): AppConfigService {
  return {
    isProduction: false,
    isTest: false,
    isDevelopment: true,
    get: (key: string) =>
      (overrides[key] ?? { LOG_LEVEL: 'info', LOG_DIR: './logs' }[key]) as never,
  } as unknown as AppConfigService;
}

/** Run pino with the redaction rules the app uses and capture one line. */
function logWith(payload: Record<string, unknown>): Record<string, unknown> {
  const options = buildLoggerOptions(fakeConfig()).pinoHttp as pino.LoggerOptions;
  let line = '';

  const sink = new Writable({
    write(chunk, _encoding, callback) {
      line += String(chunk);
      callback();
    },
  });

  const logger = pino({ level: 'info', redact: options.redact, serializers: {} }, sink);
  logger.info(payload, 'test');

  return JSON.parse(line) as Record<string, unknown>;
}

describe('logger configuration', () => {
  it('silences the logger entirely under test', () => {
    const options = buildLoggerOptions({
      ...fakeConfig(),
      isTest: true,
    } as AppConfigService).pinoHttp as pino.LoggerOptions;

    expect(options.level).toBe('silent');
  });

  it('applies the request logger to a named catch-all, not the legacy bare star', () => {
    // A bare '*' still works, but only because Nest auto-converts it and warns twice
    // on every boot. Keeping the named form keeps startup output clean.
    expect(buildLoggerOptions(fakeConfig()).forRoutes).toEqual([
      { path: '{*path}', method: RequestMethod.ALL },
    ]);
  });

  it('redacts passwords, codes and tokens out of a request body', () => {
    const output = logWith({
      req: {
        body: {
          phone: '+251911234567',
          password: 'Qedami-Bid-7731',
          newPassword: 'Qedami-Reset-8812',
          currentPassword: 'Qedami-Bid-7731',
          code: '481596',
          token: 'opaque-refresh-token',
        },
      },
    });

    const body = (output.req as { body: Record<string, string> }).body;
    expect(body.password).toBe('[redacted]');
    expect(body.newPassword).toBe('[redacted]');
    expect(body.currentPassword).toBe('[redacted]');
    expect(body.code).toBe('[redacted]');
    expect(body.token).toBe('[redacted]');
    expect(JSON.stringify(output)).not.toContain('481596');
    expect(JSON.stringify(output)).not.toContain('Qedami-Bid-7731');
  });

  it('redacts credential headers and Set-Cookie', () => {
    const output = logWith({
      req: {
        headers: {
          authorization: 'Bearer secret-access-token',
          cookie: 'access_token=secret; csrf_token=secret',
          'x-csrf-token': 'secret-csrf',
        },
      },
      res: { headers: { 'set-cookie': ['refresh_token=secret'] } },
    });

    expect(JSON.stringify(output)).not.toContain('secret');
  });

  it('redacts stored hashes and raw provider payloads wherever they appear', () => {
    const output = logWith({
      user: { id: 'u1', passwordHash: '$argon2id$hash' },
      session: { tokenHash: 'abc123' },
      otp: { codeHash: 'def456' },
      payload: { amount: 10_000, tx_ref: 'secret-reference' },
    });

    const json = JSON.stringify(output);
    expect(json).not.toContain('$argon2id$hash');
    expect(json).not.toContain('abc123');
    expect(json).not.toContain('def456');
    expect(json).not.toContain('secret-reference');
  });
});
