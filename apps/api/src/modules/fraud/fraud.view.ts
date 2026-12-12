import type { FraudFlag } from '@prisma/client';
import type { FraudOutcome, FraudSeverity, FraudSignal } from '@qedami/shared';

export interface FraudFlagView {
  id: string;
  userId: string;
  signal: FraudSignal;
  severity: FraudSeverity;
  details: Record<string, unknown>;
  outcome: FraudOutcome | null;
  reviewedAt: string | null;
  reviewedById: string | null;
  createdAt: string;
  /** True while nobody has reviewed it: what makes a HIGH flag block a win. */
  open: boolean;
}

export function toFraudFlagView(flag: FraudFlag): FraudFlagView {
  return {
    id: flag.id,
    userId: flag.userId,
    signal: flag.signal as FraudSignal,
    severity: flag.severity as FraudSeverity,
    details: (flag.details ?? {}) as Record<string, unknown>,
    outcome: (flag.outcome as FraudOutcome | null) ?? null,
    reviewedAt: flag.reviewedAt?.toISOString() ?? null,
    reviewedById: flag.reviewedById,
    createdAt: flag.createdAt.toISOString(),
    open: flag.reviewedAt === null,
  };
}
