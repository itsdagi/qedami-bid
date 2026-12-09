import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { FixedClock } from '../../src/common/clock';
import { PrismaService } from '../../src/infra/prisma.service';
import { RateLimitService } from '../../src/infra/rate-limit.service';

describe('RateLimitService (B2)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let clock: FixedClock;
  let limiter: RateLimitService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await closeApp(app);
  });

  beforeEach(async () => {
    await prisma.rateLimit.deleteMany({});
    clock = new FixedClock(new Date('2026-12-09T10:00:00.000Z'));
    limiter = new RateLimitService(prisma, clock);
  });

  const rule = { key: 'spec:counter', limit: 3, windowSeconds: 60 };

  it('counts up to the limit and then blocks', async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const verdict = await limiter.hit(rule);
      expect(verdict).toMatchObject({ allowed: true, count: attempt, limit: 3 });
      expect(verdict.retryAfterSeconds).toBe(0);
    }

    const blocked = await limiter.hit(rule);
    expect(blocked.allowed).toBe(false);
    expect(blocked.count).toBe(4);
    expect(blocked.retryAfterSeconds).toBe(60);
  });

  it('says how long is left, counting from the start of the window', async () => {
    await limiter.hit(rule);
    clock.advanceSeconds(25);
    await limiter.hit(rule);
    await limiter.hit(rule);

    const blocked = await limiter.hit(rule);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(35);
  });

  it('starts a new window once the old one has passed', async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) await limiter.hit(rule);
    expect((await limiter.peek(rule.key))?.count).toBe(4);

    clock.advanceSeconds(60);

    const afterRoll = await limiter.hit(rule);
    expect(afterRoll).toMatchObject({ allowed: true, count: 1 });
    expect((await limiter.peek(rule.key))?.windowStart.toISOString()).toBe(
      '2026-12-09T10:01:00.000Z',
    );
  });

  it('keeps separate counters per key', async () => {
    await limiter.hit({ ...rule, key: 'spec:a' });
    await limiter.hit({ ...rule, key: 'spec:a' });
    await limiter.hit({ ...rule, key: 'spec:b' });

    expect((await limiter.peek('spec:a'))?.count).toBe(2);
    expect((await limiter.peek('spec:b'))?.count).toBe(1);
  });

  it('counts a burst of concurrent requests exactly once each', async () => {
    const verdicts = await Promise.all(
      Array.from({ length: 10 }, () => limiter.hit({ ...rule, key: 'spec:burst', limit: 10 })),
    );

    expect(verdicts.map((verdict) => verdict.count).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect((await limiter.peek('spec:burst'))?.count).toBe(10);
  });

  it('stops at the first rule that blocks', async () => {
    const strict = { key: 'spec:strict', limit: 1, windowSeconds: 60 };
    const loose = { key: 'spec:loose', limit: 100, windowSeconds: 3600 };

    expect((await limiter.hitAll([strict, loose])).allowed).toBe(true);

    const blocked = await limiter.hitAll([strict, loose]);
    expect(blocked.allowed).toBe(false);
    expect(blocked.rule.key).toBe('spec:strict');

    // The second rule was never reached, so its counter stands at one.
    expect((await limiter.peek('spec:loose'))?.count).toBe(1);
  });

  it('forgets a counter on reset and clears out expired ones', async () => {
    await limiter.hit(rule);
    await limiter.reset(rule.key);
    expect(await limiter.peek(rule.key)).toBeNull();

    await limiter.hit({ ...rule, key: 'spec:old' });
    await limiter.hit({ ...rule, key: 'spec:new', windowSeconds: 3600 });
    clock.advanceSeconds(120);

    expect(await limiter.deleteExpired()).toBe(1);
    expect(await limiter.peek('spec:old')).toBeNull();
    expect(await limiter.peek('spec:new')).not.toBeNull();
  });
});
