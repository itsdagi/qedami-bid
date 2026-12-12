import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@qedami/shared';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { FraudService } from './fraud.service';
import { FraudSignalsService, type ScanSummary } from './fraud-signals.service';
import { FraudFlagsQuery, ReviewFraudFlagDto } from './dto';
import { toFraudFlagView, type FraudFlagView } from './fraud.view';

const PRIVATE = 'no-store';

/**
 * The review desk. `SUPPORT` reads the queue, because answering the telephone to
 * somebody whose win was held back means seeing why; only `ADMIN` decides, because
 * clearing a HIGH flag hands back the right to win.
 */
@ApiTags('admin: fraud')
@ApiCookieAuth('access_token')
@ApiBearerAuth()
@Roles(Role.SUPPORT, Role.ADMIN)
@Controller('admin/fraud-flags')
export class AdminFraudController {
  constructor(
    private readonly fraud: FraudService,
    private readonly signals: FraudSignalsService,
  ) {}

  @Get()
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Fraud flags, newest first; open ones by default' })
  async list(@Query() query: FraudFlagsQuery): Promise<{ items: FraudFlagView[] }> {
    const flags = await this.fraud.list(query);
    return { items: flags.map(toFraudFlagView) };
  }

  @Get(':id')
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'One flag and everything the signal recorded' })
  async find(@Param('id', ParseUUIDPipe) id: string): Promise<FraudFlagView> {
    return toFraudFlagView(await this.fraud.find(id));
  }

  /**
   * Clear or confirm. `CLEARED` lets the account win again; `CONFIRMED` keeps it out
   * whatever the severity. Reviewed once — a second decision is a new flag's job.
   */
  @Post(':id/review')
  @HttpCode(200)
  @Roles(Role.ADMIN)
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Clear or confirm a flag' })
  async review(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewFraudFlagDto,
    @CurrentUser('id') actorId: string,
  ): Promise<FraudFlagView> {
    return toFraudFlagView(await this.fraud.review(id, dto, actorId));
  }

  /**
   * Run every signal now instead of waiting for 02:00. The scan is idempotent — a
   * finding already filed and still open is not filed again — so this is safe to
   * press twice, and it is how staff check a suspicion while somebody is on the
   * telephone.
   */
  @Post('scan')
  @HttpCode(200)
  @Roles(Role.ADMIN)
  @Header('Cache-Control', PRIVATE)
  @ApiOperation({ summary: 'Run the fraud scan now' })
  scan(): Promise<ScanSummary> {
    return this.signals.scanAll();
  }
}
