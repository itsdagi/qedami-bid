import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Load `.env` before anything reads `process.env`. cPanel's Node.js app page can
 * also set variables; both must work, so real environment variables win.
 *
 * Call this first in every entry point (`main.ts`, `cron.ts`, scripts). The cron
 * process especially needs it: cPanel does not pass the app page's variables to cron.
 */
export function loadDotenvFiles(): void {
  const root = resolve(__dirname, '..');
  const files =
    process.env.NODE_ENV === 'test'
      ? ['.env.test', '.env']
      : [`.env.${process.env.NODE_ENV ?? 'development'}`, '.env'];

  for (const file of files) {
    const path = resolve(root, file);
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
}
