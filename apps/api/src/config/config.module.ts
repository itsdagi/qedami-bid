import { Global, Module } from '@nestjs/common';
import { AppConfigService, ENV } from './app-config.service';
import { loadEnvOrExit, type Env } from './env.schema';

@Global()
@Module({
  providers: [{ provide: ENV, useFactory: (): Env => loadEnvOrExit() }, AppConfigService],
  exports: [AppConfigService, ENV],
})
export class ConfigModule {}
