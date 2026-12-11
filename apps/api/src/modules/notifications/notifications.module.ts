import { Global, Module, type Provider } from '@nestjs/common';
import { AppConfigService } from '../../config';
import { SmsProvider } from './sms/sms-provider';
import { ConsoleSmsProvider } from './sms/console-sms.provider';
import { HttpSmsProvider } from './sms/http-sms.provider';
import { DevSmsController } from './dev-sms.controller';
import { NotificationEvents } from './notification-events';
import { NotificationJobs } from './notifications.jobs';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

/**
 * SMS and in-app messages. Global, because nearly every section has something to say:
 * B2 the OTP, B5 the payment outcome, B7 the result, B9 the prize, B10 the exclusion.
 *
 * `SMS_PROVIDER` picks the gateway at boot. Development and tests keep the console
 * provider, whose messages the dev route can read back.
 */
const smsProvider: Provider = {
  provide: SmsProvider,
  inject: [AppConfigService, ConsoleSmsProvider, HttpSmsProvider],
  useFactory: (
    config: AppConfigService,
    console: ConsoleSmsProvider,
    http: HttpSmsProvider,
  ): SmsProvider => (config.get('SMS_PROVIDER') === 'http' ? http : console),
};

@Global()
@Module({
  controllers:
    process.env.NODE_ENV === 'production'
      ? [NotificationsController]
      : [NotificationsController, DevSmsController],
  providers: [
    ConsoleSmsProvider,
    HttpSmsProvider,
    smsProvider,
    NotificationsService,
    NotificationEvents,
    NotificationJobs,
  ],
  exports: [SmsProvider, ConsoleSmsProvider, NotificationsService],
})
export class NotificationsModule {
  // Guards against a misconfigured build: the dev route must never ship live.
  static assertDevRouteDisabled(config: AppConfigService): boolean {
    return !config.isProduction;
  }
}
