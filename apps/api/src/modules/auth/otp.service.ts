import { Injectable, Logger } from '@nestjs/common';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { OtpPurpose } from '@prisma/client';
import { ErrorCode } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { Clock } from '../../common/clock';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { RateLimitService, type RateLimitRule } from '../../infra/rate-limit.service';

export const OTP_LENGTH = 6;
export const OTP_MAX_ATTEMPTS = 5;
/** How long a caller must wait before asking for another code. */
export const OTP_RESEND_SECONDS = 60;

export interface IssuedOtp {
  /** The plain code. It is sent by SMS and then forgotten — only a hash is stored. */
  code: string;
  expiresAt: Date;
  ttlSeconds: number;
}

/**
 * One-time codes for registration, staff login, password reset and phone changes.
 * The database never holds a usable code: only an HMAC of it, keyed with
 * `OTP_HMAC_SECRET`, so a database dump cannot be replayed.
 */
@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  /**
   * Throttle code requests before anything is sent: one a minute and five an hour per
   * number, twenty an hour per IP. Every caller that sends a code goes through here,
   * so an SMS bill cannot be run up through a route that forgot to check.
   */
  async assertRequestAllowed(phone: string, ip?: string | null): Promise<void> {
    const rules: RateLimitRule[] = [
      { key: `otp:phone:burst:${phone}`, limit: 1, windowSeconds: OTP_RESEND_SECONDS },
      { key: `otp:phone:hour:${phone}`, limit: 5, windowSeconds: 3600 },
    ];
    if (ip) rules.push({ key: `otp:ip:hour:${ip}`, limit: 20, windowSeconds: 3600 });

    const verdict = await this.rateLimit.hitAll(rules);
    if (!verdict.allowed) {
      throw new ApiError(
        ErrorCode.OTP_RATE_LIMITED,
        'Too many code requests. Please wait and try again.',
        { retryAfterSeconds: verdict.retryAfterSeconds },
      );
    }
  }

  /** Issue a fresh code, killing any earlier unused code for this phone and purpose. */
  async issue(phone: string, purpose: OtpPurpose): Promise<IssuedOtp> {
    const code = this.generateCode();
    const ttlSeconds = this.config.get('OTP_TTL_SECONDS');
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    await this.prisma.$transaction([
      // "Only the newest code works": retire the others rather than leaving them live.
      this.prisma.otpCode.updateMany({
        where: { phone, purpose, consumedAt: null },
        data: { consumedAt: now },
      }),
      this.prisma.otpCode.create({
        data: { phone, purpose, codeHash: this.hashCode(phone, purpose, code), expiresAt },
      }),
    ]);

    return { code, expiresAt, ttlSeconds };
  }

  /**
   * Check a code and burn it. Throws `OTP_INVALID` for every failure — wrong, expired,
   * already used, never issued or out of attempts — so an attacker learns nothing.
   */
  async verifyAndConsume(phone: string, purpose: OtpPurpose, code: string): Promise<void> {
    const now = this.clock.now();

    const latest = await this.prisma.otpCode.findFirst({
      where: { phone, purpose, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (!latest || latest.expiresAt <= now) throw this.invalid();

    if (latest.attempts >= OTP_MAX_ATTEMPTS) {
      // Dead code: five wrong guesses already spent it.
      await this.prisma.otpCode.update({
        where: { id: latest.id },
        data: { consumedAt: now },
      });
      throw this.invalid();
    }

    if (!this.matches(latest.codeHash, phone, purpose, code)) {
      const after = await this.prisma.otpCode.update({
        where: { id: latest.id },
        data: { attempts: { increment: 1 } },
      });
      if (after.attempts >= OTP_MAX_ATTEMPTS) {
        await this.prisma.otpCode.update({
          where: { id: latest.id },
          data: { consumedAt: now },
        });
        this.logger.warn(`OTP for purpose ${purpose} spent after ${after.attempts} wrong attempts`);
      }
      throw this.invalid();
    }

    await this.prisma.otpCode.update({ where: { id: latest.id }, data: { consumedAt: now } });
  }

  /** Housekeeping for the daily cleanup job (B13). */
  async deleteOlderThan(cutoff: Date): Promise<number> {
    const result = await this.prisma.otpCode.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    return result.count;
  }

  private generateCode(): string {
    return String(randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, '0');
  }

  private hashCode(phone: string, purpose: OtpPurpose, code: string): string {
    return createHmac('sha256', this.config.get('OTP_HMAC_SECRET'))
      .update(`${phone}:${purpose}:${code}`)
      .digest('hex');
  }

  private matches(storedHash: string, phone: string, purpose: OtpPurpose, code: string): boolean {
    const expected = Buffer.from(this.hashCode(phone, purpose, code), 'hex');
    const stored = Buffer.from(storedHash, 'hex');
    if (expected.length !== stored.length) return false;
    return timingSafeEqual(expected, stored);
  }

  private invalid(): ApiError {
    return new ApiError(ErrorCode.OTP_INVALID, 'That code is wrong or has expired');
  }
}
