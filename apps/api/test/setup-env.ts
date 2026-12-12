/**
 * Jest loads this before every test file: tests always run against the local
 * `lub_test` database with predictable secrets, never a developer's dev database.
 *
 * `.env.test` is not in the repository (`.gitignore` covers `.env.*`), so the values
 * the suite needs are defaulted here as well. A fresh clone can therefore run
 * `pnpm --filter api test` with nothing but a local Postgres, and anyone who does keep
 * an `.env.test` still has it win.
 */
import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

process.env.NODE_ENV = 'test';

const envTest = resolve(__dirname, '..', '.env.test');
if (existsSync(envTest)) loadDotenv({ path: envTest, override: true });

/** What the test suite needs beyond the schema's own defaults. */
const TEST_DEFAULTS: Record<string, string> = {
  PORT: '4001',
  DATABASE_URL: 'postgresql://lub:lub@localhost:5432/lub_test',
  DATABASE_POOL_MAX: '5',
  APP_URL: 'http://localhost:3000',
  API_URL: 'http://localhost:4001',
  CORS_ORIGINS: 'http://localhost:3000',
  COOKIE_DOMAIN: 'localhost',
  JWT_ACCESS_SECRET: 'test-access-secret-test-access-secret-test-access-secret',
  JWT_REFRESH_SECRET: 'test-refresh-secret-test-refresh-secret-test-refresh',
  OTP_HMAC_SECRET: 'test-otp-secret-test-otp-secret-test-otp-secret',
  TERMS_VERSION: '2026-12-01',
  // Chapa is enabled so the signed-callback path is covered. MOCK stays first, so it is
  // the provider a checkout uses by default, and CHAPA_BASE_URL points nowhere on
  // purpose: a test that reached the real API would be a bug.
  PAYMENT_PROVIDERS: 'MOCK,CHAPA',
  CHAPA_SECRET_KEY: 'test-chapa-secret-key',
  CHAPA_WEBHOOK_SECRET: 'test-chapa-webhook-secret',
  CHAPA_BASE_URL: 'http://127.0.0.1:9/chapa',
  PAYMENT_WINDOW_MINUTES: '15',
  SMS_PROVIDER: 'console',
  STORAGE_DRIVER: 'local',
  UPLOAD_DIR: './uploads-test',
  UPLOAD_PUBLIC_URL: 'http://localhost:4001/uploads',
  SWAGGER_ENABLED: 'false',
  // The global limiter is proven by `security.spec.ts`, which switches it on for its
  // own app. Everywhere else it would only count fixture traffic from one address.
  RATE_LIMITS_ENABLED: 'false',
};

for (const [name, value] of Object.entries(TEST_DEFAULTS)) {
  process.env[name] ??= value;
}

process.env.LOG_LEVEL = 'silent';
