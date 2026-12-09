import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { ErrorCode } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;

/** OWASP's Argon2id baseline: 19 MiB, two passes. Comfortable on a shared host. */
const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

@Injectable()
export class PasswordService implements OnModuleInit {
  private readonly logger = new Logger(PasswordService.name);
  private commonPasswords: Set<string> | null = null;
  private dummyHash: string | null = null;

  async onModuleInit(): Promise<void> {
    await Promise.all([this.loadCommonPasswords(), this.loadDummyHash()]);
  }

  /**
   * At least 8 characters, at least one letter and one digit, and not one of the
   * 10,000 most common passwords. Throws `VALIDATION_FAILED` listing what is wrong,
   * so the frontend can show every problem at once.
   */
  async assertStrong(password: string): Promise<void> {
    const problems: string[] = [];

    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      problems.push('PASSWORD_TOO_SHORT');
    }
    if (typeof password === 'string' && password.length > MAX_PASSWORD_LENGTH) {
      problems.push('PASSWORD_TOO_LONG');
    }
    if (!/[A-Za-z\p{L}]/u.test(password ?? '')) problems.push('PASSWORD_NEEDS_LETTER');
    if (!/\d/.test(password ?? '')) problems.push('PASSWORD_NEEDS_DIGIT');

    if (problems.length === 0 && (await this.isCommon(password))) {
      problems.push('PASSWORD_TOO_COMMON');
    }

    if (problems.length > 0) {
      throw new ApiError(
        ErrorCode.VALIDATION_FAILED,
        'Choose a stronger password: at least 8 characters with a letter and a number, and not a commonly used one.',
        { reasons: problems },
      );
    }
  }

  async isCommon(password: string): Promise<boolean> {
    const list = await this.loadCommonPasswords();
    return list.has(password.toLowerCase());
  }

  async hash(password: string): Promise<string> {
    return hash(password, ARGON2_OPTIONS);
  }

  /** Constant-time comparison inside Argon2; a malformed stored hash is a failure, not a crash. */
  async verify(storedHash: string, password: string): Promise<boolean> {
    try {
      return await verify(storedHash, password, ARGON2_OPTIONS);
    } catch {
      return false;
    }
  }

  /**
   * Verify against a throwaway hash so a login for a phone that has no account costs
   * the same time as one that does. Without it, response time reveals which numbers
   * are registered.
   */
  async verifyAgainstDummy(password: string): Promise<boolean> {
    return this.verify(await this.loadDummyHash(), password);
  }

  private async loadDummyHash(): Promise<string> {
    if (!this.dummyHash) {
      this.dummyHash = await this.hash(randomBytes(24).toString('base64url'));
    }
    return this.dummyHash;
  }

  private async loadCommonPasswords(): Promise<Set<string>> {
    if (this.commonPasswords) return this.commonPasswords;

    try {
      const file = join(__dirname, 'data', 'common-passwords.txt');
      const text = await readFile(file, 'utf8');
      this.commonPasswords = new Set(
        text
          .split('\n')
          .map((line) => line.trim().toLowerCase())
          .filter((line) => line.length > 0),
      );
      this.logger.log(`Loaded ${this.commonPasswords.size} common passwords`);
    } catch (error) {
      // Never block sign-ups because a data file is missing; the other rules still apply.
      this.logger.error({ err: error }, 'Could not load the common password list');
      this.commonPasswords = new Set();
    }

    return this.commonPasswords;
  }
}
