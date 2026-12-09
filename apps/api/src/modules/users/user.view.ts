import type { User } from '@prisma/client';
import type { Language, Role, UserStatus } from '@qedami/shared';

/**
 * What the API is allowed to say about a user. `passwordHash` and `dateOfBirth`
 * never leave the server. B3 extends this with `canBid` and `canBidReason`.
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
