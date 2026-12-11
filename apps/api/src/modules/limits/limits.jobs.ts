import { Injectable, OnModuleInit } from '@nestjs/common';
import { JobsService, type RecurringTask } from '../jobs';
import { LimitsService } from './limits.service';

/** `SystemState` key holding the last run. */
export const APPLY_PENDING_KEY = 'limits.apply-pending.lastRun';

/** Every ten minutes: a loosening is allowed to be a few minutes late, never early. */
export const APPLY_PENDING_EVERY_SECONDS = 600;

@Injectable()
export class LimitJobs implements OnModuleInit {
  constructor(
    private readonly jobs: JobsService,
    private readonly limits: LimitsService,
  ) {}

  onModuleInit(): void {
    this.jobs.registerRecurring(this.applyPending());
  }

  private applyPending(): RecurringTask {
    return {
      key: APPLY_PENDING_KEY,
      everySeconds: APPLY_PENDING_EVERY_SECONDS,
      run: async () => {
        await this.limits.applyPending();
      },
    };
  }
}
