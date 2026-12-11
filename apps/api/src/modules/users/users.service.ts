import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type User } from '@prisma/client';
import { ErrorCode, Language, OPEN_ORDER_STATUSES } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { Clock } from '../../common/clock';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';
import { OtpService, OTP_RESEND_SECONDS } from '../auth/otp.service';
import { PasswordService } from '../auth/password.service';
import { SessionsService } from '../auth/sessions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SmsProvider } from '../notifications/sms/sms-provider';
import { renderTemplate } from '../notifications/templates';
import { EligibilityService } from './eligibility.service';
import { toMeView, type MeView } from './user.view';
import type {
  ChangePasswordDto,
  CloseAccountDto,
  ConfirmPhoneChangeDto,
  StartPhoneChangeDto,
  UpdateProfileDto,
} from './dto';

/** Everything `/me` can do. One service, because every change here needs the same care:
 *  confirm who is asking, change one thing, then decide which sessions may survive. */
@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eligibility: EligibilityService,
    private readonly passwords: PasswordService,
    private readonly otp: OtpService,
    private readonly sessions: SessionsService,
    private readonly sms: SmsProvider,
    private readonly notifications: NotificationsService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  /**
   * Readable even when the account is suspended or closed: `canBidReason` is how the
   * web app explains the situation, and an access token can outlive a suspension by
   * up to its 15-minute lifetime.
   */
  async me(userId: string): Promise<MeView> {
    return this.view(await this.require(userId));
  }

  async updateProfile(userId: string, dto: UpdateProfileDto): Promise<MeView> {
    if (dto.fullName === undefined && dto.language === undefined) {
      throw ApiError.validation('Send at least one of fullName or language');
    }

    await this.requireActive(userId);

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(dto.fullName === undefined ? {} : { fullName: dto.fullName }),
        ...(dto.language === undefined ? {} : { language: dto.language as Language }),
      },
    });

    return this.view(user);
  }

  /**
   * Change the password with the old one, then sign every other device out. The
   * session making the change keeps working, so the user is not logged out of the
   * page they are on.
   */
  async changePassword(
    userId: string,
    sessionId: string | undefined,
    dto: ChangePasswordDto,
  ): Promise<{ ok: true; revokedSessions: number }> {
    const user = await this.requireActive(userId);

    if (!(await this.passwords.verify(user.passwordHash, dto.currentPassword))) {
      throw new ApiError(ErrorCode.INVALID_CREDENTIALS, 'That password is wrong');
    }
    if (dto.newPassword === dto.currentPassword) {
      throw ApiError.validation('Choose a password you have not used here before', {
        reasons: ['PASSWORD_UNCHANGED'],
      });
    }

    await this.passwords.assertStrong(dto.newPassword);
    const passwordHash = await this.passwords.hash(dto.newPassword);

    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash } });
    const revokedSessions = await this.sessions.revokeAllForUser(userId, sessionId);

    // Somebody whose password was changed without their knowing must hear about it.
    await this.notifications.notify(userId, 'PASSWORD_CHANGED', undefined);

    return { ok: true, revokedSessions };
  }

  /** Send a code to the number the user wants to move to. */
  async startPhoneChange(
    userId: string,
    dto: StartPhoneChangeDto,
    ip?: string | null,
  ): Promise<{ resendAfterSeconds: number }> {
    const user = await this.requireActive(userId);
    this.assertNewPhone(user, dto.newPhone);
    await this.assertPhoneFree(dto.newPhone);

    await this.otp.assertRequestAllowed(dto.newPhone, ip);

    const issued = await this.otp.issue(dto.newPhone, 'CHANGE_PHONE');
    await this.sendSms(
      dto.newPhone,
      renderTemplate(user.language, 'OTP', {
        code: issued.code,
        minutes: Math.max(1, Math.round(issued.ttlSeconds / 60)),
      }),
    );

    return { resendAfterSeconds: OTP_RESEND_SECONDS };
  }

  /** Confirm with the code sent to the new number and the account password. */
  async confirmPhoneChange(userId: string, dto: ConfirmPhoneChangeDto): Promise<MeView> {
    const user = await this.requireActive(userId);
    this.assertNewPhone(user, dto.newPhone);

    if (!(await this.passwords.verify(user.passwordHash, dto.password))) {
      throw new ApiError(ErrorCode.INVALID_CREDENTIALS, 'That password is wrong');
    }

    await this.assertPhoneFree(dto.newPhone);
    await this.otp.verifyAndConsume(dto.newPhone, 'CHANGE_PHONE', dto.code);

    try {
      const updated = await this.prisma.user.update({
        where: { id: userId },
        data: { phone: dto.newPhone, phoneVerifiedAt: this.clock.now() },
      });

      // To the number we are leaving, so a hijacked account still raises the alarm
      // somewhere the owner can see. It cannot go through `notify`, which addresses a
      // user rather than a number, and that user's number is now the new one.
      await this.sendSms(
        user.phone,
        renderTemplate(user.language, 'PHONE_CHANGED', { newPhone: dto.newPhone }),
      );

      return this.view(updated);
    } catch (error) {
      // Someone claimed the number between the check and the write.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw phoneTaken();
      }
      throw error;
    }
  }

  /**
   * Close the account: status `CLOSED` and every session revoked. Bids, payments and
   * orders stay for the legal retention period — a closed account is not a deleted one.
   * `AccountsAnonymiseJob` clears the personal fields once that period is up.
   */
  async closeAccount(
    userId: string,
    dto: CloseAccountDto,
  ): Promise<{ ok: true; status: 'CLOSED'; revokedSessions: number }> {
    const user = await this.requireActive(userId);

    if (!(await this.passwords.verify(user.passwordHash, dto.password))) {
      throw new ApiError(ErrorCode.INVALID_CREDENTIALS, 'That password is wrong');
    }

    const pending = await this.prisma.order.findFirst({
      where: { userId, status: { in: OPEN_ORDER_STATUSES } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, status: true, dueAt: true },
    });

    if (pending) {
      throw new ApiError(
        ErrorCode.ORDER_PENDING,
        'You have won an item that is still being settled. Finish or cancel that order first.',
        { orderId: pending.id, status: pending.status, dueAt: pending.dueAt.toISOString() },
      );
    }

    await this.prisma.user.update({ where: { id: userId }, data: { status: 'CLOSED' } });
    const revokedSessions = await this.sessions.revokeAllForUser(userId);

    return { ok: true, status: 'CLOSED', revokedSessions };
  }

  /** Record acceptance of the version the server is running right now. */
  async acceptTerms(userId: string): Promise<MeView> {
    await this.requireActive(userId);

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        termsVersion: this.config.get('TERMS_VERSION'),
        termsAcceptedAt: this.clock.now(),
      },
    });

    return this.view(user);
  }

  // --- internals ------------------------------------------------------------

  /** The user behind a valid token. A missing row means the token outlived the account. */
  private async require(userId: string): Promise<User> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw ApiError.unauthenticated();
    return user;
  }

  /** The same, for anything that changes the account: a suspended user may only look. */
  private async requireActive(userId: string): Promise<User> {
    const user = await this.require(userId);
    if (user.status === 'SUSPENDED') {
      throw new ApiError(ErrorCode.ACCOUNT_SUSPENDED, 'This account has been suspended');
    }
    if (user.status === 'CLOSED') {
      throw ApiError.forbidden('This account is closed');
    }
    return user;
  }

  private async view(user: User): Promise<MeView> {
    return toMeView(user, await this.eligibility.canBidFor(user));
  }

  private assertNewPhone(user: User, newPhone: string): void {
    if (user.phone === newPhone) {
      throw ApiError.validation('That is already your phone number');
    }
  }

  private async assertPhoneFree(phone: string): Promise<void> {
    const owner = await this.prisma.user.findUnique({ where: { phone }, select: { id: true } });
    if (owner) throw phoneTaken();
  }

  /** An SMS outage must not look like a rejected request. */
  private async sendSms(phone: string, text: string): Promise<void> {
    try {
      await this.sms.send(phone, text);
    } catch (error) {
      this.logger.error({ err: error }, 'Could not send SMS');
    }
  }
}

function phoneTaken(): ApiError {
  return new ApiError(ErrorCode.PHONE_TAKEN, 'That phone number already has an account');
}
