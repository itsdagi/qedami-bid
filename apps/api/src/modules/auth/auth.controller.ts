import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AppConfigService } from '../../config';
import { Public } from './decorators/public.decorator';
import { RateLimit, RateLimitGroup } from '../security';
import { CurrentUser } from './decorators/current-user.decorator';
import { AuthService } from './auth.service';
import { OTP_RESEND_SECONDS } from './otp.service';
import { clearAuthCookies, REFRESH_TOKEN_COOKIE, setAuthCookies } from './cookies';
import { LoginDto, RegisterDto, RequestOtpDto, ResetPasswordDto } from './dto';
import type { AuthPrincipal } from './auth.types';
import type { UserView } from '../users/user.view';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: AppConfigService,
  ) {}

  @Public()
  @Post('otp/request')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a one-time code by SMS' })
  @ApiOkResponse({ schema: { example: { resendAfterSeconds: OTP_RESEND_SECONDS } } })
  requestOtp(@Body() dto: RequestOtpDto, @Req() req: Request) {
    return this.auth.requestOtp(dto, contextOf(req));
  }

  @Public()
  @Post('register')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create an account with a verified phone number' })
  async register(
    @Body() dto: RegisterDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: UserView }> {
    const { user, tokens } = await this.auth.register(dto, contextOf(req));
    setAuthCookies(res, tokens, this.config);
    return { user };
  }

  @Public()
  @Post('login')
  @RateLimit(RateLimitGroup.LOGIN)
  @HttpCode(200)
  @ApiOperation({ summary: 'Log in with phone and password' })
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: UserView }> {
    const { user, tokens } = await this.auth.login(dto, contextOf(req));
    setAuthCookies(res, tokens, this.config);
    return { user };
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({ summary: 'Rotate the refresh token and issue a new access token' })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    const tokens = await this.auth.refresh(readRefreshCookie(req), contextOf(req));
    setAuthCookies(res, tokens, this.config);
    return { ok: true };
  }

  @Post('logout')
  @HttpCode(200)
  @ApiOperation({ summary: 'Revoke this session' })
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() principal?: AuthPrincipal,
  ): Promise<{ ok: true }> {
    await this.auth.logout(readRefreshCookie(req), principal?.sessionId);
    clearAuthCookies(res, this.config);
    return { ok: true };
  }

  @Post('logout-all')
  @HttpCode(200)
  @ApiOperation({ summary: 'Revoke every session of this account' })
  async logoutAll(
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() principal: AuthPrincipal,
  ): Promise<{ ok: true; revoked: number }> {
    const revoked = await this.auth.logoutAll(principal.id);
    clearAuthCookies(res, this.config);
    return { ok: true, revoked };
  }

  @Public()
  @Post('password/reset')
  @HttpCode(200)
  @ApiOperation({ summary: 'Set a new password with an SMS code; signs out every device' })
  async resetPassword(
    @Body() dto: ResetPasswordDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    await this.auth.resetPassword(dto);
    clearAuthCookies(res, this.config);
    return { ok: true };
  }
}

function contextOf(req: Request) {
  return {
    userAgent: req.headers['user-agent'] ?? null,
    ip: req.ip ?? null,
    deviceId: headerValue(req.headers['x-device-id']),
  };
}

/** A header sent twice arrives as an array; the first value is the one we keep. */
function headerValue(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function readRefreshCookie(req: Request): string | undefined {
  return (req.cookies as Record<string, string> | undefined)?.[REFRESH_TOKEN_COOKIE];
}
