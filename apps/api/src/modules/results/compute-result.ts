/** The algorithm's own version, stored on every result so an old one stays explainable. */
export const ALGORITHM_VERSION = 'lub-v1';

export type ConfirmedBid = { id: string; userId: string; amountSantim: number };

export interface ComputedResult {
  /** The lowest unique amount from an eligible bidder, or null when there is none. */
  winner: ConfirmedBid | null;
  /** Every eligible unique bid, lowest first: `[0]` wins, `[1]` is the first fallback. */
  ranked: ConfirmedBid[];
  /** How many amounts exactly one person bid, counted before eligibility. */
  uniqueAmountCount: number;
  totalConfirmedBids: number;
  totalParticipants: number;
}

/**
 * The whole game, in one pure function: the lowest amount exactly one person bid wins.
 *
 * Uniqueness is always counted over every confirmed bid, including those of bidders who
 * are later disqualified. Being disqualified only loses you the right to win — your bid
 * still made that amount unavailable to everyone else, because that is what the other
 * bidders were playing against.
 *
 * No randomness, no clock, no database: given the same bids it returns the same winner
 * for ever, which is what makes a published result checkable by anyone.
 */
export function computeResult(
  bids: ConfirmedBid[],
  ineligibleUserIds: Set<string> = new Set(),
): ComputedResult {
  const counts = new Map<number, number>();
  for (const bid of bids) {
    counts.set(bid.amountSantim, (counts.get(bid.amountSantim) ?? 0) + 1);
  }

  const unique = bids
    .filter((bid) => counts.get(bid.amountSantim) === 1)
    .sort((a, b) => a.amountSantim - b.amountSantim);

  const ranked = unique.filter((bid) => !ineligibleUserIds.has(bid.userId));

  return {
    winner: ranked[0] ?? null,
    ranked,
    uniqueAmountCount: unique.length,
    totalConfirmedBids: bids.length,
    totalParticipants: new Set(bids.map((bid) => bid.userId)).size,
  };
}

/** Confirmed amounts and how many bids each one has, lowest first. */
export function amountDistribution(bids: ConfirmedBid[]): { amountSantim: number; count: number }[] {
  const counts = new Map<number, number>();
  for (const bid of bids) {
    counts.set(bid.amountSantim, (counts.get(bid.amountSantim) ?? 0) + 1);
  }

  return [...counts.entries()]
    .map(([amountSantim, count]) => ({ amountSantim, count }))
    .sort((a, b) => a.amountSantim - b.amountSantim);
}
