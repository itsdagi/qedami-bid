/**
 * One interface for every SMS gateway. B2 ships the console provider;
 * B11 adds an HTTP provider for a real Ethiopian gateway behind the same shape.
 */
export abstract class SmsProvider {
  abstract readonly code: string;

  /** Deliver `text` to an E.164 phone number. Throws if the gateway refuses it. */
  abstract send(phone: string, text: string): Promise<void>;
}

export interface SentSms {
  phone: string;
  text: string;
  sentAt: string;
}
