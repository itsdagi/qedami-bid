import { Injectable, Logger } from '@nestjs/common';
import { maskPhone } from '@qedami/shared';
import { AppConfigService } from '../../../config';
import { Clock } from '../../../common/clock';
import { SmsProvider, type SentSms } from './sms-provider';

/**
 * Development and test provider. It keeps the last message per phone in memory so
 * `GET /dev/last-sms?phone=` can hand it to end-to-end tests, and it prints the
 * message only in development — an OTP code must never reach a log anywhere else.
 */
@Injectable()
export class ConsoleSmsProvider extends SmsProvider {
  readonly code = 'console';

  private readonly logger = new Logger('Sms');
  private readonly lastByPhone = new Map<string, SentSms>();

  constructor(
    private readonly config: AppConfigService,
    private readonly clock: Clock,
  ) {
    super();
  }

  async send(phone: string, text: string): Promise<void> {
    this.lastByPhone.set(phone, { phone, text, sentAt: this.clock.isoNow() });

    if (this.config.isDevelopment) {
      this.logger.log(`SMS to ${maskPhone(phone)}: ${text}`);
    } else {
      // Never the body: it may carry an OTP code.
      this.logger.log(`SMS to ${maskPhone(phone)} (${text.length} characters)`);
    }
  }

  lastFor(phone: string): SentSms | null {
    return this.lastByPhone.get(phone) ?? null;
  }

  clear(): void {
    this.lastByPhone.clear();
  }
}
