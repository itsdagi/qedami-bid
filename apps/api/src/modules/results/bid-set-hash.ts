import { createHash } from 'node:crypto';
import type { ConfirmedBid } from './compute-result';

/** The header `bids.csv` starts with. It is not part of the hash. */
export const BIDS_CSV_HEADER = 'bidId,amountSantim';

/**
 * A fingerprint of exactly the bids a result was computed from: one
 * `<bidId>:<amountSantim>` line per confirmed bid, sorted by bid id, joined with
 * newlines, SHA-256 in hex.
 *
 * Anyone can download `bids.csv` and recompute this, which is the point: the platform
 * cannot quietly add or drop a bid after the fact without the hash changing.
 */
export function bidSetHash(bids: Pick<ConfirmedBid, 'id' | 'amountSantim'>[]): string {
  return createHash('sha256').update(bidSetLines(bids).join('\n'), 'utf8').digest('hex');
}

/** The hashed lines, in order. Exported so the CSV and the hash cannot drift apart. */
export function bidSetLines(bids: Pick<ConfirmedBid, 'id' | 'amountSantim'>[]): string[] {
  return sortById(bids).map((bid) => `${bid.id}:${bid.amountSantim}`);
}

/** `bids.csv`: the same rows in the same order, as comma-separated values. */
export function bidsCsv(bids: Pick<ConfirmedBid, 'id' | 'amountSantim'>[]): string {
  const rows = sortById(bids).map((bid) => `${bid.id},${bid.amountSantim}`);
  return [BIDS_CSV_HEADER, ...rows].join('\n');
}

/** Bid id order, the one order both the hash and the CSV are defined in. */
function sortById<T extends { id: string }>(bids: T[]): T[] {
  return [...bids].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
