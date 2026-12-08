import request from 'supertest';
import { Body, Controller, Post } from '@nestjs/common';
import { IsInt, IsString, Min } from 'class-validator';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createProbeApp, closeApp } from '../utils/test-app';

class ProbeDto {
  @IsString()
  name!: string;

  @IsInt()
  @Min(1)
  amountSantim!: number;
}

@Controller('probe')
class ProbeController {
  @Post()
  create(@Body() body: ProbeDto): { ok: true; body: ProbeDto } {
    return { ok: true, body };
  }
}

/**
 * The global ValidationPipe is configured once in `configureApp`; these tests prove
 * `whitelist` and `forbidNonWhitelisted` are on and that failures use the error format.
 */
describe('global validation (B1)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createProbeApp([ProbeController]);
  });

  afterAll(async () => {
    await closeApp(app);
  });

  it('accepts a valid body', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/probe')
      .send({ name: 'Kebede', amountSantim: 137 })
      .expect(201, { ok: true, body: { name: 'Kebede', amountSantim: 137 } });
  });

  it('rejects an unknown field with 400 VALIDATION_FAILED', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/probe')
      .send({ name: 'Kebede', amountSantim: 137, isAdmin: true })
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(response.body.error.details)).toContain('isAdmin');
  });

  it('rejects a missing field with 400 VALIDATION_FAILED', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/probe')
      .send({ name: 'Kebede' })
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(response.body.error.details)).toContain('amountSantim');
  });

  it('rejects a wrong type without coercing it', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/probe')
      .send({ name: 'Kebede', amountSantim: '137' })
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('refuses a body larger than 100 KB', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/probe')
      .send({ name: 'x'.repeat(200 * 1024), amountSantim: 1 });

    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });
});
