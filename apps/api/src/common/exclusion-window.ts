import type { Prisma } from '@prisma/client';

/**
 * "This account is on a break or has excluded itself, right now."
 *
 * Three places need the same answer and must never disagree: B3's eligibility check
 * before a bid, B10's own view of the exclusion, and B11's refusal to send a message
 * that invites somebody back to bidding. The predicate lives here so there is one
 * reading of it — an exclusion that has started and either has no end or ends later.
 */
export function activeExclusionWhere(userId: string, now: Date): Prisma.SelfExclusionWhereInput {
  return {
    userId,
    startsAt: { lte: now },
    OR: [{ endsAt: null }, { endsAt: { gt: now } }],
  };
}
