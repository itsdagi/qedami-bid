import type { Auction } from '@prisma/client';

/** The smallest entry fee we will take: 1 ETB. Below that the fees cost more than they earn. */
export const MIN_ENTRY_FEE_SANTIM = 100;
/** How far ahead a published auction must start, so staff can still fix a mistake. */
export const MIN_LEAD_MINUTES = 5;
/** The shortest an auction may be open. */
export const MIN_OPEN_MINUTES = 60;
/** Fewer choices than this and the game is a coin toss, not a lowest-unique-bid auction. */
export const MIN_POSSIBLE_AMOUNTS = 100;

export interface FieldProblem {
  field: string;
  constraints: string[];
}

/** The subset of an auction the publish checks read. */
export type PublishCandidate = Pick<
  Auction,
  | 'titleAm'
  | 'titleEn'
  | 'descriptionAm'
  | 'descriptionEn'
  | 'images'
  | 'minBidSantim'
  | 'maxBidSantim'
  | 'bidStepSantim'
  | 'entryFeeSantim'
  | 'startsAt'
  | 'closesAt'
  | 'resultsAt'
>;

export interface PublishContext {
  now: Date;
  settlementWindowMinutes: number;
}

/**
 * How many amounts a bidder can choose between. The step has to divide the range
 * exactly, or the top of the range would be unreachable and `maxBidSantim` would be a
 * lie.
 */
export function possibleAmountCount(candidate: PublishCandidate): number | null {
  const span = candidate.maxBidSantim - candidate.minBidSantim;
  if (candidate.bidStepSantim < 1 || span < 0) return null;
  if (span % candidate.bidStepSantim !== 0) return null;
  return span / candidate.bidStepSantim + 1;
}

/**
 * Everything that must be true before an auction may be published. Returns every
 * problem at once, each naming its field, so staff can fix a draft in one pass
 * instead of discovering the next fault after each save.
 */
export function checkPublishable(
  candidate: PublishCandidate,
  context: PublishContext,
): FieldProblem[] {
  const problems: FieldProblem[] = [];
  const add = (field: string, message: string) => problems.push({ field, constraints: [message] });

  for (const field of ['titleAm', 'titleEn', 'descriptionAm', 'descriptionEn'] as const) {
    if (candidate[field].trim().length === 0) add(field, `${field} must be filled in`);
  }

  if (candidate.images.length === 0) add('images', 'An auction needs at least one image');

  if (candidate.minBidSantim >= candidate.maxBidSantim) {
    add('maxBidSantim', 'maxBidSantim must be greater than minBidSantim');
  }

  const amounts = possibleAmountCount(candidate);
  if (amounts === null) {
    add('bidStepSantim', 'bidStepSantim must divide the range between minBid and maxBid exactly');
  } else if (amounts < MIN_POSSIBLE_AMOUNTS) {
    add(
      'bidStepSantim',
      `The bid range allows ${amounts} amounts; at least ${MIN_POSSIBLE_AMOUNTS} are needed`,
    );
  }

  if (candidate.entryFeeSantim < MIN_ENTRY_FEE_SANTIM) {
    add('entryFeeSantim', `entryFeeSantim must be at least ${MIN_ENTRY_FEE_SANTIM} santim`);
  }

  const earliestStart = new Date(context.now.getTime() + MIN_LEAD_MINUTES * 60 * 1000);
  if (candidate.startsAt < earliestStart) {
    add('startsAt', `startsAt must be at least ${MIN_LEAD_MINUTES} minutes from now`);
  }

  const earliestClose = new Date(candidate.startsAt.getTime() + MIN_OPEN_MINUTES * 60 * 1000);
  if (candidate.closesAt < earliestClose) {
    add('closesAt', `closesAt must be at least ${MIN_OPEN_MINUTES} minutes after startsAt`);
  }

  const earliestResults = new Date(
    candidate.closesAt.getTime() + context.settlementWindowMinutes * 60 * 1000,
  );
  if (candidate.resultsAt < earliestResults) {
    add(
      'resultsAt',
      `resultsAt must be at least ${context.settlementWindowMinutes} minutes after closesAt`,
    );
  }

  return problems;
}
