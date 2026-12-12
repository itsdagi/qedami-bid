import { Global, Module } from '@nestjs/common';
import { AdminFraudController } from './admin-fraud.controller';
import { FraudEvents } from './fraud-events';
import { FraudJobs } from './fraud.jobs';
import { FraudService } from './fraud.service';
import { FraudSignalsService } from './fraud-signals.service';

/**
 * Fraud signals (B13). Global, like the audit and limits modules: the bid endpoint
 * and the payment pipeline both report into it, and neither should have to grow an
 * import to do so.
 */
@Global()
@Module({
  controllers: [AdminFraudController],
  providers: [FraudService, FraudSignalsService, FraudEvents, FraudJobs],
  exports: [FraudService, FraudSignalsService],
})
export class FraudModule {}
