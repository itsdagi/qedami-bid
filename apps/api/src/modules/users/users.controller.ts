import { Body, Controller, Get, HttpCode, Patch, Post, Req, Res } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCookieAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AppConfigService } from '../../config';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { clearAuthCookies } from '../auth/cookies';
import { OTP_RESEND_SECONDS } from '../auth/otp.service';
import type { AuthPrincipal } from '../auth/auth.types';
import { UsersService } from './users.service';
import type { MeView } from './user.view';
import {
  ChangePasswordDto,
  CloseAccountDto,
  ConfirmPhoneChangeDto,
  StartPhoneChangeDto,
  UpdateProfileDto,
} from './dto';

/** Everything about the signed-in user. No route here takes a user id: it is always
 *  the account behind the token, so one user can never read or change another. */
@ApiTags('me')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Controller('me')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly config: AppConfigService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'The signed-in user, with whether they may bid right now' })
  me(@CurrentUser() principal: AuthPrincipal): Promise<MeView> {
    return this.users.me(principal.id);
  }

  @Patch()
  @ApiOperation({ summary: 'Change your name or language' })
  updateProfile(
    @CurrentUser() principal: AuthPrincipal,
    @Body() dto: UpdateProfileDto,
  ): Promise<MeView> {
    return this.users.updateProfile(principal.id, dto);
  }

  @Post('password')
  @HttpCode(200)
  @ApiOperation({ summary: 'Change your password; signs out every other device' })
  changePassword(
    @CurrentUser() principal: AuthPrincipal,
    @Body() dto: ChangePasswordDto,
  ): Promise<{ ok: true; revokedSessions: number }> {
    return this.users.changePassword(principal.id, principal.sessionId, dto);
  }

  @Post('phone/start')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a code to the number you want to move to' })
  @ApiOkResponse({ schema: { example: { resendAfterSeconds: OTP_RESEND_SECONDS } } })
  startPhoneChange(
    @CurrentUser() principal: AuthPrincipal,
    @Body() dto: StartPhoneChangeDto,
    @Req() req: Request,
  ): Promise<{ resendAfterSeconds: number }> {
    return this.users.startPhoneChange(principal.id, dto, req.ip ?? null);
  }

  @Post('phone/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Switch to the new number with the code and your password' })
  confirmPhoneChange(
    @CurrentUser() principal: AuthPrincipal,
    @Body() dto: ConfirmPhoneChangeDto,
  ): Promise<MeView> {
    return this.users.confirmPhoneChange(principal.id, dto);
  }

  @Post('close')
  @HttpCode(200)
  @ApiOperation({ summary: 'Close your account; signs out every device' })
  async closeAccount(
    @CurrentUser() principal: AuthPrincipal,
    @Body() dto: CloseAccountDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true; status: 'CLOSED'; revokedSessions: number }> {
    const result = await this.users.closeAccount(principal.id, dto);
    clearAuthCookies(res, this.config);
    return result;
  }

  @Post('terms/accept')
  @HttpCode(200)
  @ApiOperation({ summary: 'Accept the current terms version' })
  acceptTerms(@CurrentUser() principal: AuthPrincipal): Promise<MeView> {
    return this.users.acceptTerms(principal.id);
  }
}
