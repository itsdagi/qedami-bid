import { Controller, Get, Header, HttpCode } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Clock } from '../../common/clock';
import { Public } from '../auth/decorators/public.decorator';
import { HealthService, type HealthReport } from './health.service';

@ApiTags('health')
@Controller()
export class HealthController {
  constructor(
    private readonly health: HealthService,
    private readonly clock: Clock,
  ) {}

  @Public()
  @Get('health')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Liveness of the API, the database and the cron heartbeat' })
  @ApiOkResponse({
    schema: {
      example: {
        status: 'ok',
        db: 'up',
        cron: 'stale',
        cronHeartbeatAt: null,
        version: '0.1.0',
        now: '2026-12-20T09:00:00.000Z',
      },
    },
  })
  async getHealth(): Promise<HealthReport> {
    return this.health.check();
  }

  @Public()
  @Get('time')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Server time in UTC, used to sync countdowns' })
  @ApiOkResponse({ schema: { example: { now: '2026-12-20T09:00:00.000Z' } } })
  getTime(): { now: string } {
    return { now: this.clock.isoNow() };
  }
}
