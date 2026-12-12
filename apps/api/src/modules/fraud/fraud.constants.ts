/**
 * The thresholds behind the signal table.
 *
 * The first five numbers are the specification's. The last two are not: it asks for
 * "a run of consecutive low amounts" without saying how long a run is or how low is
 * low, so they are a judgement written down in one place rather than buried in a
 * query. Five consecutive amounts inside the twenty cheapest is a pattern no honest
 * pair of bidders produces by accident, and it is cheap to loosen.
 */

/** One `payerPhone` that has paid entry fees for this many accounts. */
export const SHARED_PAYER_ACCOUNTS = 3;

/** One device that this many accounts have signed in from. */
export const SHARED_DEVICE_ACCOUNTS = 3;
export const SHARED_DEVICE_DAYS = 30;

/** New accounts from one address inside the window. */
export const IP_BURST_ACCOUNTS = 5;
export const IP_BURST_HOURS = 24;

/** Bids by one account in one auction inside the window. */
export const VELOCITY_BIDS = 50;
export const VELOCITY_MINUTES = 10;

/** How many consecutive amounts a linked group must cover before it is coordinated. */
export const COVERAGE_RUN_LENGTH = 5;

/** How far up the ladder still counts as "low": the cheapest N permitted amounts. */
export const COVERAGE_LOW_AMOUNTS = 20;

/**
 * How long an open flag for the same signal is left to stand before the same finding
 * raises another. Without it the nightly scan would file the same shared payer every
 * night until somebody reviewed it.
 */
export const FLAG_DEDUPE_HOURS = 24 * 30;
