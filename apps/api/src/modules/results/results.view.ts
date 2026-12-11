import type { AuctionResult } from '@prisma/client';
import { maskPhone } from '@qedami/shared';

/** How many amounts one page of the distribution carries. */
export const DISTRIBUTION_PAGE_SIZE = 200;

export interface ResultWinnerView {
  /** `Kebede A.` — enough to recognise yourself, not enough to find anybody. */
  displayName: string;
  phoneMasked: string;
}

export interface AmountCount {
  amountSantim: number;
  count: number;
}

export interface PublicResultView {
  status: string;
  winningAmountSantim: number | null;
  winner: ResultWinnerView | null;
  totalConfirmedBids: number;
  totalParticipants: number;
  uniqueAmountCount: number;
  bidSetHash: string;
  algorithmVersion: string;
  computedAt: string;
  /** Confirmed amounts and their counts, 200 at a time. Never any identities. */
  distribution: AmountCount[];
  distributionMeta: { nextCursor: string | null; count: number };
}

/**
 * `Kebede Abebe Bikila` → `Kebede A.` A winner is named enough to be recognisable to
 * themselves and to people who know them, and no more than that.
 */
export function publicDisplayName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'A bidder';
  const [first, ...rest] = parts;
  return rest.length === 0 ? first : `${first} ${rest[0].charAt(0).toUpperCase()}.`;
}

export function toPublicResultView(
  result: AuctionResult,
  status: string,
  winner: { fullName: string; phone: string } | null,
  distribution: AmountCount[],
  nextCursor: string | null,
): PublicResultView {
  return {
    status,
    winningAmountSantim: result.winningAmountSantim,
    winner: winner
      ? { displayName: publicDisplayName(winner.fullName), phoneMasked: maskPhone(winner.phone) }
      : null,
    totalConfirmedBids: result.totalConfirmedBids,
    totalParticipants: result.totalParticipants,
    uniqueAmountCount: result.uniqueAmountCount,
    bidSetHash: result.bidSetHash,
    algorithmVersion: result.algorithmVersion,
    computedAt: result.computedAt.toISOString(),
    distribution,
    distributionMeta: { nextCursor, count: distribution.length },
  };
}
