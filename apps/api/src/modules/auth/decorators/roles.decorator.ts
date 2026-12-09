import { SetMetadata } from '@nestjs/common';
import type { Role } from '@qedami/shared';

export const ROLES_KEY = 'auth:roles';

/** Restrict a route to the given roles. Checked by `RolesGuard`. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
