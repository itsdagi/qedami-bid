import { EnvValidationError, formatEnvIssues, loadEnv, loadEnvOrExit } from './env.schema';

const base: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgresql://lub:lub@localhost:5432/lub_test',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
  OTP_HMAC_SECRET: 'c'.repeat(16),
  TERMS_VERSION: '2026-12-01',
};

describe('loadEnv', () => {
  it('fills in defaults', () => {
    const env = loadEnv(base);
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(4000);
    expect(env.DATABASE_POOL_MAX).toBe(5);
    expect(env.SETTLEMENT_WINDOW_MINUTES).toBe(15);
    expect(env.WINNER_PAYMENT_HOURS).toBe(48);
    expect(env.WINNER_FALLBACK_MAX).toBe(2);
    expect(env.BID_CUTOFF_SECONDS).toBe(60);
    expect(env.CRON_MAX_SECONDS).toBe(50);
    expect(env.PAYMENT_PROVIDERS).toEqual(['MOCK']);
    expect(env.STORAGE_DRIVER).toBe('local');
    expect(env.SWAGGER_ENABLED).toBe(false);
  });

  it('coerces numbers, lists and booleans', () => {
    const env = loadEnv({
      ...base,
      PORT: '4100',
      CORS_ORIGINS: 'http://a.test, http://b.test ,',
      PAYMENT_PROVIDERS: 'MOCK,CHAPA',
      CHAPA_SECRET_KEY: 'k',
      CHAPA_WEBHOOK_SECRET: 's',
      SWAGGER_ENABLED: 'true',
    });
    expect(env.PORT).toBe(4100);
    expect(env.CORS_ORIGINS).toEqual(['http://a.test', 'http://b.test']);
    expect(env.PAYMENT_PROVIDERS).toEqual(['MOCK', 'CHAPA']);
    expect(env.SWAGGER_ENABLED).toBe(true);
  });

  it('rejects a missing DATABASE_URL with a readable message', () => {
    const { DATABASE_URL, ...withoutDb } = base;
    expect(() => loadEnv(withoutDb)).toThrow(EnvValidationError);
    try {
      loadEnv(withoutDb);
    } catch (error) {
      expect((error as Error).message).toContain('DATABASE_URL');
      expect((error as Error).message).toContain('Invalid environment configuration');
    }
  });

  it('rejects a DATABASE_URL that is not postgres', () => {
    expect(() => loadEnv({ ...base, DATABASE_URL: 'mysql://localhost/db' })).toThrow(
      /postgresql:\/\//,
    );
  });

  it('rejects short JWT secrets', () => {
    expect(() => loadEnv({ ...base, JWT_ACCESS_SECRET: 'short' })).toThrow(/at least 32/);
  });

  it('requires Chapa keys when Chapa is enabled', () => {
    expect(() => loadEnv({ ...base, PAYMENT_PROVIDERS: 'CHAPA' })).toThrow(/CHAPA_SECRET_KEY/);
  });

  it('requires S3 settings when the storage driver is r2', () => {
    expect(() => loadEnv({ ...base, STORAGE_DRIVER: 'r2' })).toThrow(/S3_BUCKET/);
  });

  it('refuses the MOCK provider in production', () => {
    expect(() =>
      loadEnv({ ...base, NODE_ENV: 'production', PAYMENT_PROVIDERS: 'MOCK,CHAPA' }),
    ).toThrow(/MOCK provider must not be enabled in production/);
  });

  it('refuses identical JWT secrets in production', () => {
    expect(() =>
      loadEnv({
        ...base,
        NODE_ENV: 'production',
        PAYMENT_PROVIDERS: 'CHAPA',
        CHAPA_SECRET_KEY: 'k',
        CHAPA_WEBHOOK_SECRET: 's',
        JWT_REFRESH_SECRET: 'a'.repeat(32),
      }),
    ).toThrow(/must differ from JWT_ACCESS_SECRET/);
  });
});

describe('loadEnvOrExit', () => {
  it('exits with code 1 and prints the problem', () => {
    const exit = jest.spyOn(process, 'exit').mockImplementation(((): never => {
      throw new Error('exited');
    }) as never);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const { DATABASE_URL, ...withoutDb } = base;
    expect(() => loadEnvOrExit(withoutDb)).toThrow('exited');
    expect(exit).toHaveBeenCalledWith(1);
    expect(error.mock.calls[0]?.[0]).toContain('DATABASE_URL');

    exit.mockRestore();
    error.mockRestore();
  });
});

describe('formatEnvIssues', () => {
  it('names the variable and the reason', () => {
    const text = formatEnvIssues([
      {
        code: 'invalid_type',
        expected: 'string',
        received: 'undefined',
        path: ['DATABASE_URL'],
        message: 'Required',
      } as never,
    ]);
    expect(text).toContain('- DATABASE_URL: is required but was not set');
    expect(text).toContain('.env.example');
  });
});
