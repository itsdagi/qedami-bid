import { NotificationChannel } from '@qedami/shared';
import type { en } from './en';

export type TemplateName = keyof typeof en;

/** How a template behaves: where it goes, and whether quiet hours apply to it. */
export interface TemplateSpec {
  channels: NotificationChannel[];
  /**
   * Urgent messages ignore quiet hours. The specification names OTPs and winner
   * messages; a self-exclusion confirmation is here too, because somebody who has just
   * closed their own account at midnight should not be left wondering whether it worked.
   */
  urgent?: boolean;
  /**
   * True for a message whose point is to bring somebody back to bidding. These are not
   * sent to a user on a break or a self-exclusion — that is what the break is for.
   */
  invitesBidding?: boolean;
  /** Sent inside the request that caused it (B2's OTP), never through the queue. */
  immediate?: boolean;
}

const SMS = NotificationChannel.SMS;
const IN_APP = NotificationChannel.IN_APP;

/**
 * The catalogue, as the specification's table lays it out, plus the two security
 * notices B3 left for this section (`PHONE_CHANGED`, `PASSWORD_CHANGED`).
 *
 * `notify()` reads the channels from here, so a caller normally names a template and
 * nothing else; passing channels explicitly is for the rare case that wants fewer.
 */
export const TEMPLATES: Record<TemplateName, TemplateSpec> = {
  OTP: { channels: [SMS], urgent: true, immediate: true },
  ALREADY_REGISTERED: { channels: [SMS], immediate: true },

  BIDS_CONFIRMED: { channels: [IN_APP] },
  BIDS_LATE_REFUND: { channels: [SMS, IN_APP] },
  PAYMENT_FAILED: { channels: [IN_APP] },
  AUCTION_CLOSING_SOON: { channels: [IN_APP], invitesBidding: true },
  RESULTS_OUT: { channels: [IN_APP] },
  YOU_WON: { channels: [SMS, IN_APP], urgent: true },
  WINNER_REMINDER: { channels: [SMS], urgent: true },
  ORDER_FORFEITED: { channels: [SMS, IN_APP] },
  ORDER_SHIPPED: { channels: [SMS, IN_APP] },
  SELF_EXCLUSION_STARTED: { channels: [SMS], urgent: true },
  REFUND_COMPLETED: { channels: [SMS, IN_APP] },

  /**
   * Goes to the number the account is leaving, so it is sent in the request like an
   * OTP: `notify()` addresses a user, and that user's number is now the new one.
   */
  PHONE_CHANGED: { channels: [SMS], urgent: true, immediate: true },
  PASSWORD_CHANGED: { channels: [SMS], urgent: true },
};

/** Templates that go out by SMS, which is what the one-part length rule applies to. */
export function smsTemplates(): TemplateName[] {
  return (Object.keys(TEMPLATES) as TemplateName[]).filter((name) =>
    TEMPLATES[name].channels.includes(SMS),
  );
}
