import { INestApplication, Module, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from '../../src/app.module';
import { ConfigModule } from '../../src/config';
import { CommonModule } from '../../src/common/common.module';
import { configureApp } from '../../src/main';

/** Boot the real application exactly as `main.ts` does, minus listening on a port. */
export async function createTestApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: false,
    rawBody: true,
  });
  configureApp(app);
  await app.init();
  return app;
}

/**
 * Boot a tiny app with the same global pipes and filter but only the controllers
 * given — used to test cross-cutting behaviour without inventing real endpoints.
 */
export async function createProbeApp(
  controllers: Type<unknown>[],
): Promise<NestExpressApplication> {
  @Module({ imports: [ConfigModule, CommonModule], controllers })
  class ProbeModule {}

  const app = await NestFactory.create<NestExpressApplication>(ProbeModule, {
    logger: false,
    rawBody: true,
  });
  configureApp(app);
  await app.init();
  return app;
}

export async function closeApp(app: INestApplication | undefined): Promise<void> {
  if (app) await app.close();
}
