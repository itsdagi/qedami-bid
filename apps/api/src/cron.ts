import 'reflect-metadata';
import { loadDotenvFiles } from './bootstrap';

loadDotenvFiles();

import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { JobRunner } from './modules/jobs/job-runner.service';

/**
 * Second entry point. cPanel runs `node dist/cron.js` every minute:
 *
 *   * * * * * cd /home/USER/api && /home/USER/nodevenv/api/22/bin/node dist/cron.js >> logs/cron.log 2>&1
 *
 * It boots a Nest application context without HTTP, does one pass of the job queue
 * and exits. The process must always end so the next minute starts fresh.
 */
async function runCron(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    bufferLogs: false,
    abortOnError: false,
  });

  try {
    const summary = await app.get(JobRunner).runOnce();
    process.stdout.write(`${JSON.stringify({ cron: summary })}\n`);
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  runCron()
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      console.error('Cron run failed:', error);
      process.exit(1);
    });
}

export { runCron };
