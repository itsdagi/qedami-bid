import type { Auction, Bid } from '@prisma/client';
import type { AuctionStatus, FeedbackMode } from '@qedami/shared';

/** One row in a public list. Deliberately small: lists are polled. */
export interface AuctionListItem {
  id: string;
  slug: string;
  titleAm: string;
  titleEn: string;
  coverImageUrl: string | null;
  retailValueSantim: number;
  entryFeeSantim: number;
  deliveryFeeSantim: number;
  minBidSantim: number;
  maxBidSantim: number;
  startsAt: string;
  closesAt: string;
  resultsAt: string;
  status: AuctionStatus;
  featured: boolean;
  participantCount: number;
}

/** The detail page. Both languages, because the reader can switch without a reload. */
export interface AuctionDetail extends AuctionListItem {
  descriptionAm: string;
  descriptionEn: string;
  imageUrls: string[];
  bidStepSantim: number;
  maxBidsPerUser: number | null;
  feedbackMode: FeedbackMode;
  possibleAmountCount: number;
  cancelReason: string | null;
  /** So a countdown can correct for a wrong device clock. */
  serverTime: string;
}

/** What admins see: the stored row as it is, keys and all. */
export interface AdminAuctionView extends AuctionDetail {
  images: string[];
  createdById: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuctionViewContext {
  /** Turns a storage key into a URL; `StorageService.publicUrl`. */
  imageUrl: (key: string) => string;
  participantCount?: number;
  now: Date;
}

export function toListItem(auction: Auction, context: AuctionViewContext): AuctionListItem {
  return {
    id: auction.id,
    slug: auction.slug,
    titleAm: auction.titleAm,
    titleEn: auction.titleEn,
    coverImageUrl: auction.images[0] ? context.imageUrl(auction.images[0]) : null,
    retailValueSantim: auction.retailValueSantim,
    entryFeeSantim: auction.entryFeeSantim,
    deliveryFeeSantim: auction.deliveryFeeSantim,
    minBidSantim: auction.minBidSantim,
    maxBidSantim: auction.maxBidSantim,
    startsAt: auction.startsAt.toISOString(),
    closesAt: auction.closesAt.toISOString(),
    resultsAt: auction.resultsAt.toISOString(),
    status: auction.status as AuctionStatus,
    featured: auction.featured,
    participantCount: context.participantCount ?? 0,
  };
}

export function toDetail(auction: Auction, context: AuctionViewContext): AuctionDetail {
  const span = auction.maxBidSantim - auction.minBidSantim;

  return {
    ...toListItem(auction, context),
    descriptionAm: auction.descriptionAm,
    descriptionEn: auction.descriptionEn,
    imageUrls: auction.images.map(context.imageUrl),
    bidStepSantim: auction.bidStepSantim,
    maxBidsPerUser: auction.maxBidsPerUser,
    feedbackMode: auction.feedbackMode as FeedbackMode,
    possibleAmountCount:
      auction.bidStepSantim > 0 && span % auction.bidStepSantim === 0
        ? span / auction.bidStepSantim + 1
        : 0,
    cancelReason: auction.cancelReason,
    serverTime: context.now.toISOString(),
  };
}

export function toAdminView(auction: Auction, context: AuctionViewContext): AdminAuctionView {
  return {
    ...toDetail(auction, context),
    images: auction.images,
    createdById: auction.createdById,
    createdAt: auction.createdAt.toISOString(),
    updatedAt: auction.updatedAt.toISOString(),
  };
}

/**
 * One row of an auction's bid list, which staff may read only once the auction has
 * stopped taking bids. The payer's name and number are here because the list is what
 * a fraud question is answered from; nothing else about them is.
 */
export interface AdminBidRow {
  id: string;
  amountSantim: number;
  status: string;
  userId: string;
  userFullName: string;
  userPhone: string;
  paymentId: string;
  confirmedAt: string | null;
  createdAt: string;
}

export function toAdminBidRow(
  bid: Bid & { user: { id: string; fullName: string; phone: string } },
): AdminBidRow {
  return {
    id: bid.id,
    amountSantim: bid.amountSantim,
    status: bid.status,
    userId: bid.user.id,
    userFullName: bid.user.fullName,
    userPhone: bid.user.phone,
    paymentId: bid.paymentId,
    confirmedAt: bid.confirmedAt?.toISOString() ?? null,
    createdAt: bid.createdAt.toISOString(),
  };
}
