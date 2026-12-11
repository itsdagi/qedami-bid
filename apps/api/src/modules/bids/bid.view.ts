import type { Auction, Bid, Payment } from '@prisma/client';
import type { BidFeedback, BidOutcome, BidStatus } from '@qedami/shared';

/** One of the caller's own bids. Nobody ever sees another bidder's amounts. */
export interface MyBidView {
  id: string;
  amountSantim: number;
  status: BidStatus;
  /**
   * `LOWEST_UNIQUE` / `UNIQUE` / `NOT_UNIQUE` while the auction runs. Null for a
   * `BLIND` auction, for a bid that is not confirmed, and once the result is out —
   * `outcome` is the final word from then on.
   */
  feedback: BidFeedback | null;
  /**
   * The final word once the auction is resulted: `WON`, `UNIQUE_NOT_LOWEST`,
   * `NOT_UNIQUE`, `LATE` or `EXPIRED`. Null until then (B7).
   */
  outcome: BidOutcome | null;
  createdAt: string;
  confirmedAt: string | null;
  paymentId: string;
  paymentStatus: string;
}

type BidWithPayment = Bid & { payment: Pick<Payment, 'status'> };

export function toMyBidView(
  bid: BidWithPayment,
  outcomes: Map<string, BidOutcome> = new Map(),
  feedback: Map<string, BidFeedback> = new Map(),
): MyBidView {
  return {
    id: bid.id,
    amountSantim: bid.amountSantim,
    status: bid.status,
    feedback: feedback.get(bid.id) ?? null,
    outcome: outcomes.get(bid.id) ?? null,
    createdAt: bid.createdAt.toISOString(),
    confirmedAt: bid.confirmedAt?.toISOString() ?? null,
    paymentId: bid.paymentId,
    paymentStatus: bid.payment.status,
  };
}

/** The auction a group of the caller's bids belongs to, as `GET /me/bids` lists it. */
export interface BidAuctionSummary {
  id: string;
  slug: string;
  titleAm: string;
  titleEn: string;
  status: string;
  closesAt: string;
  resultsAt: string;
}

export interface MyBidsGroup {
  /** The auction's id, so the page can key and link by it. */
  id: string;
  auction: BidAuctionSummary;
  bids: MyBidView[];
}

export function toMyBidsGroup(
  auction: Auction & { bids: BidWithPayment[] },
  outcomes: Map<string, BidOutcome> = new Map(),
): MyBidsGroup {
  return {
    id: auction.id,
    auction: {
      id: auction.id,
      slug: auction.slug,
      titleAm: auction.titleAm,
      titleEn: auction.titleEn,
      status: auction.status,
      closesAt: auction.closesAt.toISOString(),
      resultsAt: auction.resultsAt.toISOString(),
    },
    bids: auction.bids.map((bid) => toMyBidView(bid, outcomes)),
  };
}
