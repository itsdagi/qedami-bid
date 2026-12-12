import { z } from 'zod';

/**
 * Every environment variable the API reads, validated once at startup.
 * Missing or malformed values stop the process with a readable message rather
 * than failing later in a request.
 */

const booleanish = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .default(defaultValue)
    .transform((value, ctx) => {
      if (typeof value === 'boolean') return value;
      const text = value.trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(text)) return true;
      if (['0', 'false', 'no', 'off', ''].includes(text)) return false;
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'expected true or false' });
      return z.NEVER;
    });

const intFromEnv = (defaultValue: number, min = 0) =>
  z.coerce.number().int().min(min).default(defaultValue);

const csv = (defaultValue: string) =>
  z
    .string()
    .default(defaultValue)
    .transform((value) =>
      value
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    );

export const PROVIDERS = ['MOCK', 'CHAPA', 'TELEBIRR', 'CBE_BIRR'] as const;

export const envSchema = z
  .object({
    // Runtime
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: intFromEnv(4000, 1),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    LOG_DIR: z.string().default('./logs'),

    // Database
    DATABASE_URL: z
      .string({ required_error: 'DATABASE_URL is required' })
      .min(1, 'DATABASE_URL is required')
      .refine(
        (value) => value.startsWith('postgres://') || value.startsWith('postgresql://'),
        'must be a postgresql:// connection string',
      ),
    DATABASE_POOL_MAX: intFromEnv(5, 1),

    // URLs
    APP_URL: z.string().url().default('http://localhost:3000'),
    API_URL: z.string().url().default('http://localhost:4000'),
    CORS_ORIGINS: csv('http://localhost:3000'),
    COOKIE_DOMAIN: z.string().default('localhost'),

    // Auth
    JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
    JWT_REFRESH_SECRET: z.string().min(32, 'must be at least 32 characters'),
    ACCESS_TOKEN_TTL: z.string().default('15m'),
    REFRESH_TOKEN_TTL: z.string().default('30d'),
    /** Staff sessions are short: a forgotten admin tab must not stay signed in. */
    STAFF_SESSION_TTL: z.string().default('8h'),
    OTP_TTL_SECONDS: intFromEnv(300, 30),
    OTP_HMAC_SECRET: z.string().min(16, 'must be at least 16 characters'),

    // Game rules
    SETTLEMENT_WINDOW_MINUTES: intFromEnv(15, 1),
    WINNER_PAYMENT_HOURS: intFromEnv(48, 1),
    WINNER_FALLBACK_MAX: intFromEnv(2, 0),
    BID_CUTOFF_SECONDS: intFromEnv(60, 0),

    // Cron
    CRON_MAX_SECONDS: intFromEnv(50, 1),

    // Security (B13)
    /**
     * The global rate limiter. On in development and production; the test suite turns
     * it off so hundreds of fixture requests from one address do not trip it, and
     * `security.spec.ts` turns it back on for the cases that prove the limits.
     */
    RATE_LIMITS_ENABLED: booleanish(true),

    // Payments
    PAYMENT_PROVIDERS: csv('MOCK').pipe(z.array(z.enum(PROVIDERS)).min(1)),
    CHAPA_SECRET_KEY: z.string().optional(),
    CHAPA_WEBHOOK_SECRET: z.string().optional(),
    CHAPA_BASE_URL: z.string().url().default('https://api.chapa.co/v1'),
    /** How long a checkout stays open. Shortened when the auction closes sooner. */
    PAYMENT_WINDOW_MINUTES: intFromEnv(15, 1),

    // SMS
    SMS_PROVIDER: z.enum(['console', 'http']).default('console'),
    SMS_API_KEY: z.string().optional(),
    SMS_SENDER_ID: z.string().default('QedamiBid'),
    /** The gateway's API root. Which gateway is a launch decision, not a code change. */
    SMS_BASE_URL: z.string().url().default('https://api.geezsms.com/api/v1'),
    SMS_SEND_PATH: z.string().default('sms/send'),

    // Storage
    STORAGE_DRIVER: z.enum(['local', 'r2']).default('local'),
    UPLOAD_DIR: z.string().default('./uploads'),
    UPLOAD_PUBLIC_URL: z.string().default('http://localhost:4000/uploads'),
    S3_ENDPOINT: z.string().optional(),
    S3_BUCKET: z.string().optional(),
    S3_ACCESS_KEY: z.string().optional(),
    S3_SECRET_KEY: z.string().optional(),
    S3_PUBLIC_URL: z.string().optional(),

    // Legal
    TERMS_VERSION: z.string().min(1, 'TERMS_VERSION is required'),
    /** How long a closed account's personal fields are kept before the daily
     *  `accounts.anonymise` job clears them. Five years by default. */
    ACCOUNT_RETENTION_DAYS: intFromEnv(1825, 1),

    // Docs
    SWAGGER_ENABLED: booleanish(false),
  })
  .superRefine((env, ctx) => {
    if (env.PAYMENT_PROVIDERS.includes('CHAPA')) {
      for (const key of ['CHAPA_SECRET_KEY', 'CHAPA_WEBHOOK_SECRET'] as const) {
        if (!env[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: 'is required when PAYMENT_PROVIDERS includes CHAPA',
          });
        }
      }
    }

    if (env.STORAGE_DRIVER === 'r2') {
      for (const key of [
        'S3_ENDPOINT',
        'S3_BUCKET',
        'S3_ACCESS_KEY',
        'S3_SECRET_KEY',
        'S3_PUBLIC_URL',
      ] as const) {
        if (!env[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: 'is required when STORAGE_DRIVER is r2',
          });
        }
      }
    }

    if (env.SMS_PROVIDER === 'http' && !env.SMS_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SMS_API_KEY'],
        message: 'is required when SMS_PROVIDER is http',
      });
    }

    if (env.NODE_ENV === 'production') {
      if (env.PAYMENT_PROVIDERS.includes('MOCK')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PAYMENT_PROVIDERS'],
          message: 'the MOCK provider must not be enabled in production',
        });
      }
      if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_REFRESH_SECRET'],
          message: 'must differ from JWT_ACCESS_SECRET',
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  constructor(public readonly issues: z.ZodIssue[]) {
    super(formatEnvIssues(issues));
    this.name = 'EnvValidationError';
  }
}

/** Turn Zod issues into lines an operator can act on. */
export function formatEnvIssues(issues: z.ZodIssue[]): string {
  const lines = issues.map((issue) => {
    const name = issue.path.join('.') || '(root)';
    const message =
      issue.code === 'invalid_type' && issue.received === 'undefined'
        ? 'is required but was not set'
        : issue.message;
    return `  - ${name}: ${message}`;
  });
  return [
    'Invalid environment configuration. Fix these variables and start again:',
    ...lines,
    '',
    'See .env.example at the repository root for every variable and an example value.',
  ].join('\n');
}

/** Parse and validate, throwing `EnvValidationError` when anything is wrong. */
export function loadEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) throw new EnvValidationError(result.error.issues);
  return result.data;
}

/** Same as `loadEnv`, but prints the problem and exits — used by the two entry points. */
export function loadEnvOrExit(raw: NodeJS.ProcessEnv = process.env): Env {
  try {
    return loadEnv(raw);
  } catch (error) {
    const message = error instanceof EnvValidationError ? error.message : String(error);
    // Console, not the logger: the logger itself depends on configuration.
    console.error(`\n${message}\n`);
    process.exit(1);
  }
}
