import 'reflect-metadata';
import { loadDotenvFiles } from './bootstrap';

loadDotenvFiles();

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { API_PREFIX } from './main';

/**
 * Writes `packages/shared/openapi.json`, which the frontend turns into a typed client.
 * CI regenerates it and fails if the committed file differs.
 */
async function generate(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix(API_PREFIX);
  await app.init();

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Qedami Bid API')
      .setDescription('Lowest unique bid platform — REST API. All money is integer santim.')
      .setVersion('1.0')
      .addCookieAuth('access_token')
      .addBearerAuth()
      .build(),
  );

  const target = resolve(__dirname, '../../../packages/shared/openapi.json');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(document, null, 2)}\n`);
  process.stdout.write(`OpenAPI written to ${target}\n`);

  await app.close();
}

void generate();
