/** English SMS and in-app copy. B11 adds the rest of the catalogue. */
export const en = {
  OTP: ({ code, minutes }: { code: string; minutes: number }) =>
    `${code} is your Qedami Bid code. It expires in ${minutes} minutes. Never share it.`,

  ALREADY_REGISTERED: () =>
    'You already have a Qedami Bid account. Please log in, or use "forgot password".',

  SELF_EXCLUDED: ({ until }: { until: string | null }) =>
    until === null
      ? 'Your Qedami Bid account is now closed to bidding, with no end date. Only our support team can lift this, and not for at least six months.'
      : `Your Qedami Bid account is now closed to bidding until ${until}. This cannot be shortened.`,
};
