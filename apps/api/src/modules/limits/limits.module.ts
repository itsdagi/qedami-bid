import { Global, Module } from '@nestjs/common';
import { ExclusionsService } from './exclusions.service';
import { LimitsController } from './limits.controller';
import { LimitJobs } from './limits.jobs';
import { LimitsService } from './limits.service';

/**
 * Spending limits, breaks and self-exclusion. Global because B6 has to ask about a
 * limit before every bid, and because B3's eligibility check reads the same exclusions.
 */
@Global()
@Module({
  controllers: [LimitsController],
  providers: [LimitsService, ExclusionsService, LimitJobs],
  exports: [LimitsService, ExclusionsService],
})
export class LimitsModule {}
