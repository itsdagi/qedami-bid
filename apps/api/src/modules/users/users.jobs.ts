import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../common/clock';
import { AppConfigService } from '../../config';
import { PrismaService } from '../../infra/prisma.service';

/**
 * Anonymised rows keep this phone prefix. It is deliberately not a phone number: the
 * column is unique, so the real number has to be replaced by something to free it for
 * re-registration, and anything shaped like a number could be mistaken for one.
 */
export const ANON_PHONE_PREFIX = 'anon:';

/** A hash no password can match — `PasswordService.verify` fails closed on it. */
const ANON_PASSWORD_HASH = '$anonymised$';

/** Date of birth is not nullable, so it is flattened rather than cleared. */
const ANON_DATE_OF_BIRTH = new Date('1970-01-01T00:00:00.000Z');

const ANON_FULL_NAME = 'Closed account';

export interface AnonymiseSummary {
  /** The cutoff used, so a run can be explained after the fact. */
  cutoff: string;
  accounts: number;
  sessions: number;
  otpCodes: number;
}

/**
 * The `accounts.anonymise` job from the catalogue: daily, clears the personal fields of
 * accounts that have been closed longer than `ACCOUNT_RETENTION_DAYS`. Bids, payments
 * and orders stay — they are financial records — but they no longer point at a name or
 * a phone number.
 *
 * B14 wires `run()` into the cron runner's recurring tasks; until then it is called by
 * its tests only.
 */
@Injectable()
export class AccountsAnonymiseJob {
  private readonly logger = new Logger(AccountsAnonymiseJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {}

  async run(): Promise<AnonymiseSummary> {
    const cutoff = this.cutoff();

    // `updatedAt` is the closest thing to a "closed at" the schema holds. A later write
    // to the row pushes anonymisation back, never forward, which is the safe direction.
    const due = await this.prisma.user.findMany({
      where: {
        status: 'CLOSED',
        updatedAt: { lte: cutoff },
        NOT: { phone: { startsWith: ANON_PHONE_PREFIX } },
      },
      select: { id: true, phone: true },
    });

    let sessions = 0;
    let otpCodes = 0;

    for (const user of due) {
      const removed = await this.anonymise(user.id, user.phone);
      sessions += removed.sessions;
      otpCodes += removed.otpCodes;
    }

    if (due.length > 0) {
      this.logger.log(
        `Anonymised ${due.length} closed accounts older than ${cutoff.toISOString()}`,
      );
    }

    return { cutoff: cutoff.toISOString(), accounts: due.length, sessions, otpCodes };
  }

  private cutoff(): Date {
    const days = this.config.get('ACCOUNT_RETENTION_DAYS');
    return new Date(this.clock.nowMs() - days * 24 * 60 * 60 * 1000);
  }

  /** One account, in one transaction: either every trace goes or none does. */
  private async anonymise(
    userId: string,
    phone: string,
  ): Promise<{ sessions: number; otpCodes: number }> {
    const [sessions, otpCodes] = await this.prisma.$transaction([
      this.prisma.session.deleteMany({ where: { userId } }),
      this.prisma.otpCode.deleteMany({ where: { phone } }),
      this.prisma.user.update({
        where: { id: userId },
        data: {
          phone: `${ANON_PHONE_PREFIX}${userId}`,
          phoneVerifiedAt: null,
          fullName: ANON_FULL_NAME,
          passwordHash: ANON_PASSWORD_HASH,
          dateOfBirth: ANON_DATE_OF_BIRTH,
        },
      }),
    ]);

    return { sessions: sessions.count, otpCodes: otpCodes.count };
  }
}
