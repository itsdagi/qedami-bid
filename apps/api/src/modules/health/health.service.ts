import { Injectable } from '@nestjs/common';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';
import { JobRunner } from '../jobs/job-runner.service';
import { CRON_HEARTBEAT_STALE_SECONDS } from '../jobs/jobs.constants';

export type UpDown = 'up' | 'down';
export type CronHealth = 'up' | 'stale';

export interface HealthReport {
  status: 'ok' | 'degraded';
  db: UpDown;
  cron: CronHealth;
  cronHeartbeatAt: string | null;
  version: string;
  now: string;
}

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobRunner: JobRunner,
    private readonly clock: Clock,
  ) {}

  async check(): Promise<HealthReport> {
    const db: UpDown = (await this.prisma.ping()) ? 'up' : 'down';

    let heartbeat: Date | null = null;
    if (db === 'up') {
      try {
        heartbeat = await this.jobRunner.readHeartbeat();
      } catch {
        heartbeat = null;
      }
    }

    const ageSeconds =
      heartbeat === null ? null : (this.clock.nowMs() - heartbeat.getTime()) / 1000;
    const cron: CronHealth =
      ageSeconds !== null && ageSeconds <= CRON_HEARTBEAT_STALE_SECONDS ? 'up' : 'stale';

    return {
      // Cron being stale does not take the API down; a dead database does.
      status: db === 'up' ? 'ok' : 'degraded',
      db,
      cron,
      cronHeartbeatAt: heartbeat ? heartbeat.toISOString() : null,
      version: process.env.npm_package_version ?? '0.1.0',
      now: this.clock.isoNow(),
    };
  }
}
