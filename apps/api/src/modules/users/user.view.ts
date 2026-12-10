import type { User } from '@prisma/client';
import type { CanBidReason, Eligibility, Language, Role, UserStatus } from '@qedami/shared';

/**
 * What the API is allowed to say about a user. `passwordHash` and `dateOfBirth`
 * never leave the server: the first is a credential, the second is only needed to
 * prove the user is an adult, which the account's existence already settles.
 */
export interface UserView {
  id: string;
  phone: string;
  fullName: string;
  language: Language;
  role: Role;
  status: UserStatus;
  phoneVerified: boolean;
  createdAt: string;
}

/** `GET /me` and every endpoint that changes the profile: the view plus eligibility. */
export interface MeView extends UserView {
  canBid: boolean;
  canBidReason: CanBidReason | null;
}

export function toUserView(user: User): UserView {
  return {
    id: user.id,
    phone: user.phone,
    fullName: user.fullName,
    language: user.language as Language,
    role: user.role as Role,
    status: user.status as UserStatus,
    phoneVerified: user.phoneVerifiedAt !== null,
    createdAt: user.createdAt.toISOString(),
  };
}

export function toMeView(user: User, eligibility: Eligibility): MeView {
  return { ...toUserView(user), canBid: eligibility.ok, canBidReason: eligibility.reason };
}
