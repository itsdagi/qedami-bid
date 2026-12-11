import { Injectable, OnModuleInit } from '@nestjs/common';
import { JobsService, JobType, type JobHandler } from '../jobs';
import { ResultsService } from './results.service';

interface ResultJobPayload {
  auctionId?: string;
}

/**
 * Registers `auction.result` with the runner. B4 queues the job when an auction is
 * published and moves it when `resultsAt` moves; this is the section that runs it.
 */
@Injectable()
export class ResultJobs implements OnModuleInit {
  constructor(
    private readonly jobs: JobsService,
    private readonly results: ResultsService,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this.resultHandler());
  }

  private resultHandler(): JobHandler<ResultJobPayload> {
    return {
      type: JobType.AUCTION_RESULT,
      run: async (payload) => {
        if (!payload.auctionId) throw new Error('Job payload has no auctionId');
        await this.results.settleAuction(payload.auctionId);
      },
    };
  }
}
