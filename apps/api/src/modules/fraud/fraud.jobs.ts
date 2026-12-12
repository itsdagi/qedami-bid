import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { addisTime } from '../../common/addis';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../infra/prisma.service';
import { JobsService, type RecurringTask } from '../jobs';
import { FraudSignalsService } from './fraud-signals.service';

/**
 * `SystemState` keys. The runner writes `fraud.nightly.lastRun` itself after every
 * pass that asks; this task keeps the time of the last scan that actually happened
 * under a key of its own, so the two cannot overwrite each other.
 */
export const FRAUD_NIGHTLY_KEY = 'fraud.nightly.lastRun';
export const FRAUD_LAST_SCAN_KEY = 'fraud.nightly.lastScan';

/** The hour in Addis Ababa the scan is meant to run at. */
export const FRAUD_NIGHTLY_HOUR = 2;

/**
 * The `fraud.nightly` task from the catalogue.
 *
 * `everySeconds` is 0, so the runner asks every pass and the wall-clock rule lives
 * here: the catalogue says 02:00 Addis Ababa, and a recurring task on its own only
 * knows how long it is since it last ran. The rule is "once per Addis day, at or
 * after 02:00" — which also means a server that was down at two o'clock scans at the
 * first pass after it comes back, instead of skipping the day.
 */
@Injectable()
export class FraudJobs implements OnModuleInit {
  private readonly logger = new Logger(FraudJobs.name);

  constructor(
    private readonly jobs: JobsService,
    private readonly signals: FraudSignalsService,
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    this.jobs.registerRecurring(this.nightly());
  }

  private nightly(): RecurringTask {
    return {
      key: FRAUD_NIGHTLY_KEY,
      everySeconds: 0,
      run: async () => {
        await this.runIfDue();
      },
    };
  }

  /** Runs the scan and returns true, or returns false because today's is done. */
  async runIfDue(): Promise<boolean> {
    const now = this.clock.now();
    if (addisTime(now).hour < FRAUD_NIGHTLY_HOUR) return false;

    const today = addisDate(now);
    const lastScan = await this.readLastScan();
    if (lastScan && addisDate(lastScan) === today) return false;

    await this.signals.scanAll();
    await this.writeLastScan(now);
    this.logger.log(`Nightly fraud scan done for ${today}`);
    return true;
  }

  private async readLastScan(): Promise<Date | null> {
    const row = await this.prisma.systemState.findUnique({ where: { key: FRAUD_LAST_SCAN_KEY } });
    const at = (row?.value as { at?: string } | null)?.at;
    return at ? new Date(at) : null;
  }

  private async writeLastScan(at: Date): Promise<void> {
    const value = { at: at.toISOString() };
    await this.prisma.systemState.upsert({
      where: { key: FRAUD_LAST_SCAN_KEY },
      create: { key: FRAUD_LAST_SCAN_KEY, value },
      update: { value },
    });
  }
}

/** The Addis Ababa calendar date of an instant, as `YYYY-MM-DD`. */
export function addisDate(at: Date): string {
  const { year, month, day } = addisTime(at);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
