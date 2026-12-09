import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { ErrorCode } from '@qedami/shared';
import { ApiError } from '../../../common/errors/api-error';
import { PrismaService } from '../../../infra/prisma.service';

/**
 * Route guard for anything that risks money: the account must exist, be active and
 * have a verified phone. B3 extends the picture with `EligibilityService.canBid`,
 * which also covers terms and self-exclusion; B6 puts both in front of bidding.
 */
@Injectable()
export class VerifiedPhoneGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const principal = request.user;
    if (!principal) throw new ApiError(ErrorCode.UNAUTHENTICATED, 'Sign in to continue');

    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      select: { status: true, phoneVerifiedAt: true },
    });

    if (!user) throw new ApiError(ErrorCode.UNAUTHENTICATED, 'Sign in to continue');
    if (user.status === 'SUSPENDED') {
      throw new ApiError(ErrorCode.ACCOUNT_SUSPENDED, 'This account has been suspended');
    }
    if (user.status === 'CLOSED') {
      throw new ApiError(ErrorCode.FORBIDDEN, 'This account is closed');
    }
    if (user.phoneVerifiedAt === null) {
      throw new ApiError(ErrorCode.PHONE_NOT_VERIFIED, 'Verify your phone number first');
    }

    return true;
  }
}
