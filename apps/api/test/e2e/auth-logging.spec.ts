import request from 'supertest';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { closeApp, createTestApp } from '../utils/test-app';
import { PrismaService } from '../../src/infra/prisma.service';
import { API, clearRateLimits, freshOtp, login, register } from '../utils/auth';

const PASSWORD = 'Qedami-Logging-5540';
const NEW_PASSWORD = 'Qedami-Logging-9918';

/** Everything the process tried to write while `run` was in flight. */
async function captureOutput(run: () => Promise<void>): Promise<string> {
  const captured: string[] = [];
  const levels = ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const;

  const spies = levels.map((level) =>
    jest
      .spyOn(Logger.prototype, level)
      .mockImplementation((...args: unknown[]) => void captured.push(args.map(String).join(' '))),
  );

  const streams = [process.stdout, process.stderr].map((stream) => {
    const original = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      captured.push(String(chunk));
      return original(chunk as string, ...(rest as []));
    }) as typeof stream.write;
    return () => {
      stream.write = original;
    };
  });

  try {
    await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
    for (const restore of streams) restore();
  }

  return captured.join('\n');
}

describe('secrets never reach the log outside development (B2)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await prisma.truncateAllTables();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  it('logs neither the OTP code nor the password through a whole account lifecycle', async () => {
    const phone = '0991000001';
    let registerCode = '';
    let resetCode = '';

    const output = await captureOutput(async () => {
      await clearRateLimits(prisma);
      registerCode = await freshOtp(app, prisma, phone);

      await register(app, prisma, {
        phone,
        code: registerCode,
        password: PASSWORD,
        status: 201,
      });

      await clearRateLimits(prisma);
      await login(app, phone, PASSWORD).expect(200);
      await login(app, phone, 'Wrong-Password-00').expect(401);

      resetCode = await freshOtp(app, prisma, phone, 'RESET_PASSWORD');
      await request(app.getHttpServer())
        .post(`${API}/auth/password/reset`)
        .send({ phone, code: resetCode, newPassword: NEW_PASSWORD })
        .expect(200);
    });

    expect(registerCode).toMatch(/^\d{6}$/);
    expect(resetCode).toMatch(/^\d{6}$/);

    for (const secret of [registerCode, resetCode, PASSWORD, NEW_PASSWORD, 'Wrong-Password-00']) {
      expect(output).not.toContain(secret);
    }
    expect(output).not.toContain(phone);
    expect(output).not.toContain('+251991000001');
  });

  it('keeps the password hash and the token hash out of the log', async () => {
    const phone = '0991000002';

    const output = await captureOutput(async () => {
      await clearRateLimits(prisma);
      await register(app, prisma, { phone, password: PASSWORD, status: 201 });
    });

    const user = await prisma.user.findUniqueOrThrow({ where: { phone: '+251991000002' } });
    const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });

    expect(output).not.toContain(user.passwordHash);
    expect(output).not.toContain(session.tokenHash);
    expect(output).not.toContain('$argon2id$');
  });
});
