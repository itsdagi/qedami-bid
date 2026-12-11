import { Module } from '@nestjs/common';
import { PaymentsModule } from '../payments/payments.module';
import { PublicResultsService } from './public-results.service';
import { AdminResultsController, ResultsController } from './results.controller';
import { ResultJobs } from './results.jobs';
import { ResultsService } from './results.service';

/**
 * The winning logic engine. The rule itself is a pure function in `compute-result.ts`;
 * everything here is the plumbing that feeds it, checks it against the database's own
 * answer, and publishes what it decided.
 */
@Module({
  imports: [PaymentsModule],
  controllers: [ResultsController, AdminResultsController],
  providers: [ResultsService, PublicResultsService, ResultJobs],
  exports: [ResultsService, PublicResultsService],
})
export class ResultsModule {}
