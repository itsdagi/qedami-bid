import 'reflect-metadata';
import { loadDotenvFiles } from './bootstrap';

loadDotenvFiles();

import { NestFactory } from '@nestjs/core';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { Logger as PinoLogger } from 'nestjs-pino';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { API_PREFIX, BODY_LIMIT } from './common/api.constants';
import { AppConfigService } from './config';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { ApiError } from './common/errors/api-error';
import { ErrorCode } from '@qedami/shared';

// Defined in common/ so feature modules can read the prefix without importing this
// entry point; re-exported here because tests and scripts have always read it here.
export { API_PREFIX, BODY_LIMIT } from './common/api.constants';

export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    // Payment webhooks (B5) need the exact bytes to check a signature.
    rawBody: true,
  });

  app.useLogger(app.get(PinoLogger));
  return configureApp(app);
}

/**
 * Everything the HTTP app needs beyond its modules: prefix, security middleware,
 * CORS, the global validation pipe and the error filter. Tests apply the same
 * function so they exercise the real configuration.
 */
export function configureApp(app: NestExpressApplication): NestExpressApplication {
  const config = app.get(AppConfigService);

  // Apache and Cloudflare sit in front, so client IPs come from X-Forwarded-For.
  app.set('trust proxy', true);

  app.setGlobalPrefix(API_PREFIX);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cookieParser());
  app.useBodyParser('json', { limit: BODY_LIMIT });
  app.useBodyParser('urlencoded', { limit: BODY_LIMIT, extended: true });

  app.enableCors({
    origin: config.get('CORS_ORIGINS'),
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-CSRF-Token',
      'Idempotency-Key',
      'X-Device-Id',
      'X-Request-Id',
      'If-None-Match',
    ],
    exposedHeaders: ['X-Request-Id', 'ETag', 'Retry-After'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
      exceptionFactory: (errors) =>
        new ApiError(ErrorCode.VALIDATION_FAILED, 'Check the highlighted fields', {
          fields: errors.map((error) => ({
            field: error.property,
            constraints: Object.values(error.constraints ?? {}),
          })),
        }),
    }),
  );

  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();

  if (config.get('SWAGGER_ENABLED')) {
    setupSwagger(app);
  }

  return app;
}

export function setupSwagger(app: NestExpressApplication): void {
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
  SwaggerModule.setup('api/docs', app, document);
}

async function bootstrap(): Promise<void> {
  const app = await createApp();
  const config = app.get(AppConfigService);
  const port = config.get('PORT');

  await app.listen(port, '0.0.0.0');
  app.get(PinoLogger).log(`API listening on ${await app.getUrl()}/${API_PREFIX}`);
}

if (require.main === module) {
  void bootstrap();
}
