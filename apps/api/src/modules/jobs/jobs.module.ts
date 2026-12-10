import { Global, Module } from '@nestjs/common';
import { JobRunner } from './job-runner.service';
import { JobsService } from './jobs.service';

/**
 * Global, because every section that defers work registers a handler here. The
 * registry is one instance: the runner can only run what has been registered in the
 * same process, which is why `cron.ts` boots the whole `AppModule`.
 */
@Global()
@Module({
  providers: [JobRunner, JobsService],
  exports: [JobRunner, JobsService],
})
export class JobsModule {}
