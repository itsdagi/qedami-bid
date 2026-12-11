import { Body, Controller, Get, Header, HttpCode, Post, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ExclusionsService, type ExclusionView } from './exclusions.service';
import { LimitsService, type LimitsView } from './limits.service';
import { SelfExcludeDto, SetLimitsDto, StartBreakDto } from './dto';

/**
 * Responsible participation. Everything here is the user acting on themselves, which is
 * why it all sits under `/me` and why none of it can be undone from here.
 */
@ApiTags('limits')
@Controller('me')
export class LimitsController {
  constructor(
    private readonly limits: LimitsService,
    private readonly exclusions: ExclusionsService,
  ) {}

  @Get('limits')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Your spending limits, what you have spent and what is left' })
  view(@CurrentUser('id') userId: string): Promise<LimitsView> {
    return this.limits.view(userId);
  }

  /** Tightening applies now; loosening waits a day. */
  @Put('limits')
  @ApiOperation({ summary: 'Set or remove your daily, weekly and monthly caps' })
  set(@CurrentUser('id') userId: string, @Body() dto: SetLimitsDto): Promise<LimitsView> {
    return this.limits.set(userId, dto);
  }

  @Post('break')
  @HttpCode(201)
  @ApiOperation({ summary: 'Stop yourself bidding for a day, a week, a month or three' })
  startBreak(
    @CurrentUser('id') userId: string,
    @Body() dto: StartBreakDto,
  ): Promise<ExclusionView> {
    return this.exclusions.startBreak(userId, dto.days);
  }

  /** Six months, a year, or for good. Cannot be undone from any endpoint. */
  @Post('self-exclusion')
  @HttpCode(201)
  @ApiOperation({ summary: 'Close your account to bidding' })
  selfExclude(
    @CurrentUser('id') userId: string,
    @CurrentUser('sessionId') sessionId: string,
    @Body() dto: SelfExcludeDto,
  ): Promise<ExclusionView> {
    return this.exclusions.selfExclude(userId, sessionId, dto.months, dto.password);
  }
}
