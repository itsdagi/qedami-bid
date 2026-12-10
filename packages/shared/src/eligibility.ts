/**
 * Why an account may not bid right now. `GET /me` returns one of these in
 * `canBidReason` so the web app can show the right call to action without
 * parsing a message, and B6 refuses a bid with the matching error code.
 */
export const CanBidReason = {
  /** An admin suspended the account. */
  ACCOUNT_SUSPENDED: 'ACCOUNT_SUSPENDED',
  /** The user closed the account themselves. */
  ACCOUNT_CLOSED: 'ACCOUNT_CLOSED',
  /** The phone number has never been confirmed with a code. */
  PHONE_NOT_VERIFIED: 'PHONE_NOT_VERIFIED',
  /** The terms changed since the user last accepted them. */
  TERMS_UPDATE_REQUIRED: 'TERMS_UPDATE_REQUIRED',
  /** The user is taking a break or has excluded themselves (B10). */
  SELF_EXCLUDED: 'SELF_EXCLUDED',
} as const;
export type CanBidReason = (typeof CanBidReason)[keyof typeof CanBidReason];

/** The answer from `EligibilityService.canBid`. */
export interface Eligibility {
  ok: boolean;
  /** Null exactly when `ok` is true. */
  reason: CanBidReason | null;
  /** Extra context for the message, e.g. when a break ends. */
  details?: Record<string, unknown>;
}
