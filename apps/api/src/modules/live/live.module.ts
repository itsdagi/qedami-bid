import { Global, Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module';
import { LiveCountersService } from './live-counters.service';
import { AdminCountersController, LiveController, MeSummaryController } from './live.controller';
import { LiveService } from './live.service';

/**
 * Live counters and the endpoints browsers poll. Global because B5 writes the counters
 * from inside its confirming transaction and B6 reads the feedback, and neither should
 * have to import a module to get at two numbers.
 */
@Global()
@Module({
  imports: [UsersModule],
  controllers: [LiveController, MeSummaryController, AdminCountersController],
  providers: [LiveCountersService, LiveService],
  exports: [LiveCountersService, LiveService],
})
export class LiveModule {}
