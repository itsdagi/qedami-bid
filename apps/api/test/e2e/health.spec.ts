import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createTestApp, closeApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { JobRunner } from '../../src/modules/jobs/job-runner.service';
import { SystemStateKey } from '../../src/modules/jobs/jobs.constants';

describe('health and time (B1)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.systemState.deleteMany({ where: { key: SystemStateKey.CRON_HEARTBEAT } });
  });

  it('reports the database up and cron stale until cron has run', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/health').expect(200);

    expect(response.body).toMatchObject({ status: 'ok', db: 'up', cron: 'stale' });
    expect(response.body.cronHeartbeatAt).toBeNull();
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('reports cron up once the heartbeat is fresh', async () => {
    await app.get(JobRunner).writeHeartbeat();

    const response = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(response.body).toMatchObject({ status: 'ok', db: 'up', cron: 'up' });
    expect(Date.parse(response.body.cronHeartbeatAt)).not.toBeNaN();
  });

  it('reports cron stale again when the heartbeat is older than 3 minutes', async () => {
    const old = new Date(Date.now() - 4 * 60 * 1000).toISOString();
    await prisma.systemState.upsert({
      where: { key: SystemStateKey.CRON_HEARTBEAT },
      create: { key: SystemStateKey.CRON_HEARTBEAT, value: { at: old } },
      update: { value: { at: old } },
    });

    const response = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(response.body.cron).toBe('stale');
  });

  it('serves the server clock in UTC ISO-8601', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/time').expect(200);

    expect(Object.keys(response.body)).toEqual(['now']);
    expect(response.body.now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.parse(response.body.now) - Date.now())).toBeLessThan(5000);
  });

  it('echoes a request id on every response', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/time').expect(200);
    expect(response.headers['x-request-id']).toBeDefined();
  });

  it('reuses a request id supplied by the edge', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/time')
      .set('X-Request-Id', 'edge-abc-123')
      .expect(200);
    expect(response.headers['x-request-id']).toBe('edge-abc-123');
  });

  it('covers unknown routes too, so a 404 can still be traced', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/nope').expect(404);
    expect(response.headers['x-request-id']).toBeDefined();
  });

  it('covers the prefix root, which the catch-all pattern must not skip', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1').expect(404);
    expect(response.headers['x-request-id']).toBeDefined();
  });
});

describe('error format (B1)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  it('returns NOT_FOUND in the error format for an unknown route', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/nope').expect(404);

    expect(response.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: expect.any(String),
      },
    });
  });

  it('returns NOT_FOUND for a route outside the API prefix too', async () => {
    const response = await request(app.getHttpServer()).get('/nope').expect(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });
});
