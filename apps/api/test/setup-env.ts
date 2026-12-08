/**
 * Jest loads this before every test file: tests always run against the local
 * `lub_test` database with predictable secrets, never a developer's dev database.
 */
import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

process.env.NODE_ENV = 'test';

const envTest = resolve(__dirname, '..', '.env.test');
if (existsSync(envTest)) loadDotenv({ path: envTest, override: true });

process.env.LOG_LEVEL = 'silent';
