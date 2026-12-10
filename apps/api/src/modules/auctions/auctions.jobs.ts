import { Injectable, OnModuleInit } from '@nestjs/common';
import { JobsService, JobType, type JobHandler, type RecurringTask } from '../jobs';
import { AuctionLifecycleService } from './auction-lifecycle.service';

export const AUCTION_SWEEPER_KEY = 'auction.sweeper.lastRun';

interface AuctionJobPayload {
  auctionId?: string;
}

/**
 * Registers the auction handlers with the job runner at startup — both entry points
 * boot `AppModule`, so the cron process has them too.
 *
 * Nothing here holds state: each handler re-reads the auction from Postgres and uses a
 * conditional update, so running one twice is harmless.
 */
@Injectable()
export class AuctionJobs implements OnModuleInit {
  constructor(
    private readonly jobs: JobsService,
    private readonly lifecycle: AuctionLifecycleService,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this.openHandler());
    this.jobs.register(this.closeHandler());
    this.jobs.registerRecurring(this.sweeper());
  }

  private openHandler(): JobHandler<AuctionJobPayload> {
    return {
      type: JobType.AUCTION_OPEN,
      run: async (payload) => {
        await this.lifecycle.open(requireAuctionId(payload));
      },
    };
  }

  private closeHandler(): JobHandler<AuctionJobPayload> {
    return {
      type: JobType.AUCTION_CLOSE,
      run: async (payload) => {
        await this.lifecycle.close(requireAuctionId(payload));
      },
    };
  }

  /** Every cron run: catch up anything whose job was lost. */
  private sweeper(): RecurringTask {
    return {
      key: AUCTION_SWEEPER_KEY,
      everySeconds: 0,
      run: async () => {
        await this.lifecycle.sweep();
      },
    };
  }
}

function requireAuctionId(payload: AuctionJobPayload): string {
  if (!payload.auctionId) throw new Error('Job payload has no auctionId');
  return payload.auctionId;
}
