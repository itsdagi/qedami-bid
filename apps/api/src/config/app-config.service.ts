import { Inject, Injectable } from '@nestjs/common';
import type { Env } from './env.schema';

export const ENV = Symbol('ENV');

/**
 * Typed access to the validated environment. Inject this instead of reading
 * `process.env` anywhere else in the codebase.
 */
@Injectable()
export class AppConfigService {
  constructor(@Inject(ENV) private readonly env: Env) {}

  get all(): Readonly<Env> {
    return this.env;
  }

  get<K extends keyof Env>(key: K): Env[K] {
    return this.env[key];
  }

  get isProduction(): boolean {
    return this.env.NODE_ENV === 'production';
  }

  get isTest(): boolean {
    return this.env.NODE_ENV === 'test';
  }

  get isDevelopment(): boolean {
    return this.env.NODE_ENV === 'development';
  }
}
