import { Injectable, Logger } from '@nestjs/common';
import { maskPhone } from '@qedami/shared';
import { AppConfigService } from '../../../config';
import { SmsProvider } from './sms-provider';

/** How long we wait on the gateway before giving up; the job will try again. */
export const SMS_TIMEOUT_MS = 15_000;

export class SmsGatewayError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'SmsGatewayError';
  }
}

/**
 * A real SMS gateway over HTTP, switched on with `SMS_PROVIDER=http`.
 *
 * The Ethiopian gateways that matter here — GeezSMS, Afro Message, Ethio Telecom's
 * bulk API — all take the same shape of request: a JSON body with the recipient, the
 * text and a sender id, authorised by a bearer key. So the shape is configured rather
 * than coded: `SMS_BASE_URL` and `SMS_SEND_PATH` point at the gateway, and picking one
 * is a launch decision, not a code change.
 *
 * Errors are thrown, never swallowed. The `notification.send` job is what decides how
 * often to try again, and after three failures the message is marked `FAILED` rather
 * than quietly lost.
 */
@Injectable()
export class HttpSmsProvider extends SmsProvider {
  readonly code = 'http';

  private readonly logger = new Logger(HttpSmsProvider.name);

  constructor(private readonly config: AppConfigService) {
    super();
  }

  async send(phone: string, text: string): Promise<void> {
    const key = this.config.get('SMS_API_KEY');
    if (!key) throw new SmsGatewayError('No SMS API key is configured');

    const base = this.config.get('SMS_BASE_URL').replace(/\/+$/, '');
    const path = this.config.get('SMS_SEND_PATH').replace(/^\/+/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SMS_TIMEOUT_MS);

    try {
      const response = await fetch(`${base}/${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: phone,
          message: text,
          sender: this.config.get('SMS_SENDER_ID'),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        // Never the body: a gateway that echoes the message would echo an OTP with it.
        throw new SmsGatewayError(`SMS gateway answered ${response.status}`);
      }

      this.logger.log(`SMS to ${maskPhone(phone)} accepted by the gateway`);
    } catch (error) {
      if (error instanceof SmsGatewayError) throw error;
      throw new SmsGatewayError(`SMS gateway request failed for ${maskPhone(phone)}`, error);
    } finally {
      clearTimeout(timer);
    }
  }
}
