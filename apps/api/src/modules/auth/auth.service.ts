import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type OtpPurpose, type User } from '@prisma/client';
import { ErrorCode, Language, Role, STAFF_ROLES } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { Clock } from '../../common/clock';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { RateLimitService } from '../../infra/rate-limit.service';
import { SmsProvider } from '../notifications/sms/sms-provider';
import { renderTemplate } from '../notifications/templates';
import { toUserView, type UserView } from '../users/user.view';
import { OtpService, OTP_RESEND_SECONDS } from './otp.service';
import { PasswordService } from './password.service';
import { SessionsService } from './sessions.service';
import { calculateAge, isAdult, MIN_AGE_YEARS, parseBirthDate } from './age';
import type { IssuedTokens, SessionContext } from './auth.types';
import type { LoginDto, RegisterDto, RequestOtpDto, ResetPasswordDto } from './dto';

export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCKOUT_SECONDS = 15 * 60;

export interface RequestContext extends SessionContext {
  ip?: string | null;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionsService,
    private readonly rateLimit: RateLimitService,
    private readonly sms: SmsProvider,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  /**
   * Send a one-time code. The answer never changes shape, so nobody can learn from it
   * which numbers already have an account: a registered phone asking to register gets
   * an SMS telling them to log in, and an unknown phone asking to reset gets nothing
   * at all — both reply `{ resendAfterSeconds: 60 }`.
   */
  async requestOtp(
    dto: RequestOtpDto,
    context: RequestContext,
  ): Promise<{ resendAfterSeconds: number }> {
    await this.otp.assertRequestAllowed(dto.phone, context.ip);

    const user = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    const language = dto.language ?? (user?.language as Language | undefined) ?? Language.am;

    if (dto.purpose === 'REGISTER' && user) {
      await this.sendSms(dto.phone, renderTemplate(language, 'ALREADY_REGISTERED', undefined));
      return { resendAfterSeconds: OTP_RESEND_SECONDS };
    }

    if (dto.purpose === 'RESET_PASSWORD' && !user) {
      return { resendAfterSeconds: OTP_RESEND_SECONDS };
    }

    const issued = await this.otp.issue(dto.phone, dto.purpose as OtpPurpose);
    await this.sendSms(
      dto.phone,
      renderTemplate(language, 'OTP', {
        code: issued.code,
        minutes: Math.max(1, Math.round(issued.ttlSeconds / 60)),
      }),
    );

    return { resendAfterSeconds: OTP_RESEND_SECONDS };
  }

  /** Verify the code, check the age, create the account and start a session. */
  async register(
    dto: RegisterDto,
    context: RequestContext,
  ): Promise<{ user: UserView; tokens: IssuedTokens }> {
    const existing = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (existing) {
      throw new ApiError(ErrorCode.PHONE_TAKEN, 'That phone number already has an account');
    }

    await this.otp.verifyAndConsume(dto.phone, 'REGISTER', dto.code);

    const dateOfBirth = parseBirthDate(dto.dateOfBirth);
    if (!dateOfBirth) throw ApiError.validation('dateOfBirth must be a real date, YYYY-MM-DD');

    const now = this.clock.now();
    if (dateOfBirth > now) throw ApiError.validation('dateOfBirth cannot be in the future');

    if (!isAdult(dateOfBirth, now)) {
      throw new ApiError(
        ErrorCode.UNDER_AGE,
        `You must be ${MIN_AGE_YEARS} or older to use Qedami Bid`,
        { minimumAge: MIN_AGE_YEARS, age: calculateAge(dateOfBirth, now) },
      );
    }

    await this.passwords.assertStrong(dto.password);
    const passwordHash = await this.passwords.hash(dto.password);

    let user: User;
    try {
      user = await this.prisma.user.create({
        data: {
          phone: dto.phone,
          fullName: dto.fullName.trim(),
          passwordHash,
          dateOfBirth,
          language: dto.language ?? Language.am,
          phoneVerifiedAt: now,
          termsVersion: this.config.get('TERMS_VERSION'),
          termsAcceptedAt: now,
        },
      });
    } catch (error) {
      // Two registrations raced on the same number; the unique index settled it.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ApiError(ErrorCode.PHONE_TAKEN, 'That phone number already has an account');
      }
      throw error;
    }

    const tokens = await this.sessions.start(user, context);
    return { user: toUserView(user), tokens };
  }

  /** Phone and password. A wrong phone and a wrong password are indistinguishable. */
  async login(
    dto: LoginDto,
    context: RequestContext,
  ): Promise<{ user: UserView; tokens: IssuedTokens }> {
    await this.assertNotLockedOut(dto.phone);

    const user = await this.prisma.user.findUnique({ where: { phone: dto.phone } });

    // Spend the same time whether or not the account exists.
    const passwordOk = user
      ? await this.passwords.verify(user.passwordHash, dto.password)
      : await this.passwords.verifyAgainstDummy(dto.password);

    if (!user || !passwordOk) {
      await this.recordLoginFailure(dto.phone);
      throw new ApiError(ErrorCode.INVALID_CREDENTIALS, 'That phone number or password is wrong');
    }

    if (user.status === 'SUSPENDED') {
      throw new ApiError(ErrorCode.ACCOUNT_SUSPENDED, 'This account has been suspended');
    }
    if (user.status === 'CLOSED') {
      // A closed account behaves exactly like a wrong password.
      await this.recordLoginFailure(dto.phone);
      throw new ApiError(ErrorCode.INVALID_CREDENTIALS, 'That phone number or password is wrong');
    }

    if (STAFF_ROLES.includes(user.role as Role)) {
      await this.secondFactor(user, dto.code, context);
    }

    await this.rateLimit.reset(loginFailureKey(dto.phone));
    const tokens = await this.sessions.start(user, context);
    return { user: toUserView(user), tokens };
  }

  async refresh(refreshToken: string | undefined, context: RequestContext): Promise<IssuedTokens> {
    return this.sessions.rotate(refreshToken, context);
  }

  async logout(refreshToken: string | undefined, sessionId?: string): Promise<void> {
    const revoked = await this.sessions.revokeByRefreshToken(refreshToken);
    if (!revoked && sessionId) await this.sessions.revokeById(sessionId);
  }

  async logoutAll(userId: string): Promise<number> {
    return this.sessions.revokeAllForUser(userId);
  }

  /** Set a new password from an SMS code, then sign every device out. */
  async resetPassword(dto: ResetPasswordDto): Promise<void> {
    await this.otp.verifyAndConsume(dto.phone, 'RESET_PASSWORD', dto.code);

    const user = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (!user) throw new ApiError(ErrorCode.OTP_INVALID, 'That code is wrong or has expired');

    await this.passwords.assertStrong(dto.newPassword);
    const passwordHash = await this.passwords.hash(dto.newPassword);

    await this.prisma.user.update({ where: { id: user.id }, data: { passwordHash } });
    await this.sessions.revokeAllForUser(user.id);
    await this.rateLimit.reset(loginFailureKey(dto.phone));
  }

  /**
   * Staff log in twice over. The first call proves the password and is answered with
   * 401 `STAFF_OTP_REQUIRED` while a `LOGIN` code goes to the phone on the account;
   * the second carries the code. Running after the password check matters: nobody can
   * make us send an SMS to a staff number without knowing the password, and a wrong
   * code counts as a failed login, so guessing it runs into the same lockout.
   */
  private async secondFactor(
    user: User,
    code: string | undefined,
    context: RequestContext,
  ): Promise<void> {
    if (!code) {
      await this.otp.assertRequestAllowed(user.phone, context.ip);
      const issued = await this.otp.issue(user.phone, 'LOGIN');
      await this.sendSms(
        user.phone,
        renderTemplate(user.language as Language, 'OTP', {
          code: issued.code,
          minutes: Math.max(1, Math.round(issued.ttlSeconds / 60)),
        }),
      );

      throw new ApiError(
        ErrorCode.STAFF_OTP_REQUIRED,
        'Enter the code we sent to your phone',
        { resendAfterSeconds: OTP_RESEND_SECONDS },
      );
    }

    try {
      await this.otp.verifyAndConsume(user.phone, 'LOGIN', code);
    } catch (error) {
      await this.recordLoginFailure(user.phone);
      throw error;
    }
  }

  // --- internals ------------------------------------------------------------

  private async assertNotLockedOut(phone: string): Promise<void> {
    const counter = await this.rateLimit.peek(loginFailureKey(phone));
    if (!counter) return;

    const endsAtMs = counter.windowStart.getTime() + LOGIN_LOCKOUT_SECONDS * 1000;
    if (counter.count >= LOGIN_MAX_FAILURES && endsAtMs > this.clock.nowMs()) {
      throw new ApiError(
        ErrorCode.LOGIN_LOCKED,
        'Too many failed attempts. Try again in a few minutes.',
        { retryAfterSeconds: Math.ceil((endsAtMs - this.clock.nowMs()) / 1000) },
      );
    }
  }

  private async recordLoginFailure(phone: string): Promise<void> {
    await this.rateLimit.hit({
      key: loginFailureKey(phone),
      limit: LOGIN_MAX_FAILURES,
      windowSeconds: LOGIN_LOCKOUT_SECONDS,
    });
  }

  /** An SMS gateway outage must never cost a user their registration. */
  private async sendSms(phone: string, text: string): Promise<void> {
    try {
      await this.sms.send(phone, text);
    } catch (error) {
      this.logger.error({ err: error }, 'Could not send SMS');
    }
  }
}

export function loginFailureKey(phone: string): string {
  return `login:fail:${phone}`;
}
