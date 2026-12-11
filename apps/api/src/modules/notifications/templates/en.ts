import { formatEtb } from '@qedami/shared';

/**
 * English SMS and in-app copy. Every template is a function from its data to text, so
 * the data a notification carries is checked by the compiler rather than by hope.
 *
 * `am.ts` must export the same keys with the same inputs; `catalogue.ts` holds the
 * channels each one goes out on.
 */
export const en = {
  OTP: ({ code, minutes }: { code: string; minutes: number }) =>
    `${code} is your Qedami Bid code. It expires in ${minutes} minutes. Never share it.`,

  ALREADY_REGISTERED: () =>
    'You already have a Qedami Bid account. Please log in, or use "forgot password".',

  SELF_EXCLUSION_STARTED: ({ until }: { until: string | null }) =>
    until === null
      ? 'Your Qedami Bid account is now closed to bidding, with no end date. Only our support team can lift this, and not for at least six months.'
      : `Your Qedami Bid account is now closed to bidding until ${until}. This cannot be shortened.`,

  PHONE_CHANGED: ({ newPhone }: { newPhone: string }) =>
    `Your Qedami Bid account now uses ${newPhone}. If this was not you, contact support at once.`,

  PASSWORD_CHANGED: () =>
    'Your Qedami Bid password was changed. If this was not you, contact support at once.',

  BIDS_CONFIRMED: ({ title, amounts }: TitleData & { amounts: number[] }) =>
    `Payment received. Your ${amounts.length === 1 ? 'bid' : 'bids'} on ${title}: ` +
    `${amounts.map((amount) => formatEtb(amount)).join(', ')} ETB. Good luck!`,

  BIDS_LATE_REFUND: ({ title }: TitleData) =>
    `Your payment for ${title} arrived after bidding closed, so those bids did not count. The entry fee is being refunded.`,

  PAYMENT_FAILED: ({ title }: TitleData) =>
    `Your payment for ${title} did not go through, so no bids were placed. Nothing has been charged.`,

  AUCTION_CLOSING_SOON: ({ title }: TitleData) =>
    `Bidding on ${title} closes in one hour.`,

  RESULTS_OUT: ({ title }: TitleData) =>
    `The results for ${title} are out. Open Qedami Bid to see how your bids did.`,

  YOU_WON: ({ title, amountSantim, hours }: WonData) =>
    `You won ${title} with ${formatEtb(amountSantim)} ETB! Pay within ${hours} hours to claim it.`,

  WINNER_REMINDER: ({ title, hours }: TitleData & { hours: number }) =>
    `${hours} hours left to pay for ${title}. After that the prize passes to another bidder.`,

  ORDER_FORFEITED: ({ title }: TitleData) =>
    `The deadline to pay for ${title} has passed, so the prize has gone to another bidder.`,

  ORDER_SHIPPED: ({ title }: TitleData) =>
    `${title} is on its way to you. We will be in touch about the handover.`,

  REFUND_COMPLETED: ({ amountSantim }: { amountSantim: number }) =>
    `Your refund of ${formatEtb(amountSantim)} ETB is on its way back to you.`,
};

/**
 * An item's name in both languages, so one notification serves readers of either:
 * `en.ts` uses `title`, `am.ts` prefers `titleAm` and falls back to it.
 */
export interface TitleData {
  title: string;
  titleAm?: string;
}

export interface WonData extends TitleData {
  amountSantim: number;
  hours: number;
}
