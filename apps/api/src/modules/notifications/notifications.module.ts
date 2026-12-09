import { Global, Module, type Provider } from '@nestjs/common';
import { AppConfigService } from '../../config';
import { SmsProvider } from './sms/sms-provider';
import { ConsoleSmsProvider } from './sms/console-sms.provider';
import { DevSmsController } from './dev-sms.controller';

/**
 * B2 builds only the SMS plumbing: an interface, the console provider and the
 * development route that reveals the last message. B11 adds the HTTP gateway,
 * in-app notifications, the template catalogue and the send queue.
 */
const smsProvider: Provider = {
  provide: SmsProvider,
  useExisting: ConsoleSmsProvider,
};

@Global()
@Module({
  controllers: process.env.NODE_ENV === 'production' ? [] : [DevSmsController],
  providers: [ConsoleSmsProvider, smsProvider],
  exports: [SmsProvider, ConsoleSmsProvider],
})
export class NotificationsModule {
  // Guards against a misconfigured build: the dev route must never ship live.
  static assertDevRouteDisabled(config: AppConfigService): boolean {
    return !config.isProduction;
  }
}
